/**
 * Event-log ingest core (obj 902181, docs/design/EVENT-LOG-MEMORY.md §5).
 *
 * Ingesters TAIL existing tables and files; the hot paths that wrote those rows
 * are unchanged. Each ingester maps a source row to zero or more `Routed`
 * events (a target memory file + one event) and hands them to `writeRouted`.
 *
 * The rules this file enforces for every ingester:
 *
 *  1. WHO / WHEN / WHY. `checkIngestEvent` refuses an event with no actor, no
 *     valid time, an unknown kind or actor type, or no `raw_ref` (the pointer to
 *     the source row: the "why"/"where from"). A refused event is recorded in
 *     `memory_ingest_errors` (code `contract`) and nothing of it is stored.
 *
 *  2. WORKSPACE WALL. The target file is decided by the ingester from SERVER
 *     data (the source row's workspace column, or the card's workspace), never
 *     from text inside the row. `appendScopedEvents` is the checked entry point
 *     for in-process hooks: every card an event names must live in the target
 *     workspace, or the whole call is refused (`WorkspaceWallError`).
 *
 *  3. FAILED WRITES ARE VISIBLE, NEVER USER-FACING. The product rule is that
 *     the log must never break the action that produced the row: ingest runs on
 *     its own tick, after the fact. A write that fails is (a) counted on the
 *     source's `memory_ingest_cursors` row (`errors`, `last_error`,
 *     `consecutive_failures`), (b) recorded per event in `memory_ingest_errors`
 *     (uid + code, never content), and (c) logged as `[memory-log]` on the
 *     console. A deterministic failure (the redactor refused a field, a
 *     contract miss) drops THAT event and the cursor moves on; a storage failure
 *     (disk, lock, file) stops the source for this tick WITHOUT moving the
 *     cursor, so nothing is lost: the next tick retries (appends are idempotent
 *     on uid).
 */
import type Database from 'better-sqlite3'
import {
  MEMORY_ACTOR_TYPES,
  isMemoryEventKind,
  kindAllowedInFile,
  type MemoryActorType,
  type MemoryEventInput,
  type MemoryFileRef,
} from '../../../../../shared/memory-log.js'
import { appendEvents, toMemoryFileRef } from '../store.js'
import { LogRedactionError } from '../redact.js'

// ── Targets ─────────────────────────────────────────────────────────────────

export interface Routed {
  file: MemoryFileRef
  event: MemoryEventInput
}

const WS_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** A workspace slug a memory file may carry, or null. */
export function validWorkspace(ws: unknown): string | null {
  return typeof ws === 'string' && WS_RE.test(ws) ? ws : null
}

export const wsFile = (workspace: string): MemoryFileRef => ({ kind: 'workspace', workspace })
export const personFile = (userId: number): MemoryFileRef => ({ kind: 'person', userId })

export function fileKey(f: MemoryFileRef): string {
  return f.kind === 'person' ? `person:${f.userId}` : `${f.kind}:${f.workspace}`
}

// ── Context: cached main-DB lookups for one tick ───────────────────────────

export interface IngestContext {
  db: Database.Database
  /** The card's CURRENT workspace (null = no such card / no valid slug). */
  cardWorkspace(cardId: number | null | undefined): string | null
  /** Is this bare word a username on this install? */
  isUsername(name: string): boolean
  /** Every LIVE workspace slug on this install (install-wide events fan out to each). */
  workspaces(): string[]
  /**
   * `ws` when it names a workspace this install has (live, archived or deleted:
   * history stays where it happened), else null. A stale slug in an old row
   * (e.g. a column default) must not create a memory file nobody can read.
   */
  knownWorkspace(ws: unknown): string | null
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name)
}

export function makeContext(db: Database.Database): IngestContext {
  const cards = new Map<number, string | null>()
  const users = new Map<string, boolean>()
  let wsList: string[] | null = null
  let allWs: Set<string> | null = null
  const hasUsers = tableExists(db, 'users')
  const known = (ws: unknown): string | null => {
    const v = validWorkspace(ws)
    if (!v) return null
    if (!allWs) {
      try {
        allWs = new Set((db.prepare('SELECT slug FROM workspaces').all() as Array<{ slug: string }>).map(r => r.slug))
      } catch {
        allWs = new Set() // no workspaces table (a very old DB): accept any valid slug
      }
    }
    return allWs.size === 0 || allWs.has(v) ? v : null
  }
  return {
    db,
    knownWorkspace: known,
    cardWorkspace(cardId) {
      if (!Number.isSafeInteger(cardId) || (cardId as number) <= 0) return null
      const id = cardId as number
      if (!cards.has(id)) {
        const r = db.prepare('SELECT workspace FROM objectives WHERE id = ?').get(id) as { workspace: string | null } | undefined
        cards.set(id, known(r?.workspace))
      }
      return cards.get(id) ?? null
    },
    isUsername(name) {
      if (!hasUsers || !name) return false
      if (!users.has(name)) users.set(name, !!db.prepare('SELECT 1 FROM users WHERE username = ?').get(name))
      return users.get(name)!
    },
    workspaces() {
      if (wsList) return wsList
      let rows: Array<{ slug: string }> = []
      try {
        rows = db.prepare('SELECT slug FROM workspaces WHERE deleted_at IS NULL AND COALESCE(archived, 0) = 0').all() as Array<{ slug: string }>
      } catch {
        try { rows = db.prepare('SELECT slug FROM workspaces').all() as Array<{ slug: string }> } catch { rows = [] }
      }
      wsList = [...new Set(rows.map(r => validWorkspace(r.slug)).filter((s): s is string => !!s))]
      return wsList
    },
  }
}

// ── Who: actor strings → actor type ────────────────────────────────────────

const SYSTEM_WORDS = /^(?:system|server|poller|state-poller|scheduler|routine-scheduler|flow-engine|fanout-tick|production-intake|merger|kb-setup|machine|webhook|github|auto-merge|auto-deploy)\b/i

/**
 * Classify an actor string the board already writes (`user:3`, `bot:dev`,
 * `agent_key:7:label`, `state-poller`, `cc-123-…`, a bare username).
 */
export function actorTypeOf(actor: string | null | undefined, ctx?: Pick<IngestContext, 'isUsername'>): MemoryActorType {
  const a = (actor ?? '').trim()
  if (!a) return 'system'
  if (/^user:/i.test(a)) return 'person'
  if (/^(?:bot|chat|standing|high-agency|agent):/i.test(a)) return 'bot'
  if (/^(?:agent_key|api|key|intake-token|mcp):/i.test(a)) return 'external'
  if (/^cc-review-/i.test(a) || /^reviewer\b/i.test(a)) return 'reviewer'
  if (/^cc-(?:[a-z]+-)*\d+-/i.test(a) || /^worker\b/i.test(a)) return 'worker'
  if (/^server:|^system:/i.test(a) || SYSTEM_WORDS.test(a)) return 'system'
  if (ctx?.isUsername(a)) return 'person'
  return 'system'
}

/** `cc-<card>-<ms>`, `cc-review-<card>-…`, `cc-plan-<card>-…` → the card id. */
export function cardIdFromSessionId(sessionId: string | null | undefined): number | null {
  const m = /^cc-(?:[a-z]+-)*(\d+)-/.exec(sessionId ?? '')
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** Main-DB time text (`YYYY-MM-DD HH:MM:SS`, UTC) or ISO → ISO UTC. Null when unparseable. */
export function isoFromDb(t: string | null | undefined): string | null {
  if (!t || typeof t !== 'string') return null
  const s = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t) ? `${t.replace(' ', 'T')}Z` : t
  const ms = Date.parse(s)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

export function parseJson(v: unknown): Record<string, unknown> {
  if (typeof v !== 'string' || !v) return {}
  try {
    const o = JSON.parse(v)
    return o && typeof o === 'object' && !Array.isArray(o) ? o as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

// ── The contract (who / when / why) ────────────────────────────────────────

const ACTOR_TYPES = new Set<string>(MEMORY_ACTOR_TYPES)

/**
 * The fields every ingested event must carry. Returns the list of problems
 * (empty = ok). The store itself also refuses a missing uid / kind / actor
 * type / time; this adds WHO (actor) and WHERE FROM (raw_ref) for the ingest
 * path, which the store leaves optional for other writers.
 */
export function checkIngestEvent(ev: MemoryEventInput | null | undefined): string[] {
  const out: string[] = []
  if (!ev || typeof ev !== 'object') return ['event is not an object']
  if (typeof ev.uid !== 'string' || !ev.uid.trim()) out.push('uid')
  if (typeof ev.occurred_at !== 'string' || Number.isNaN(Date.parse(ev.occurred_at))) out.push('occurred_at')
  if (!isMemoryEventKind(ev.kind)) out.push('kind')
  if (!ACTOR_TYPES.has(ev.actor_type as string)) out.push('actor_type')
  if (typeof ev.actor !== 'string' || !ev.actor.trim()) out.push('actor')
  if (typeof ev.raw_ref !== 'string' || !ev.raw_ref.trim()) out.push('raw_ref')
  return out
}

export class IngestContractError extends Error {
  constructor(readonly missing: string[], uid: string) {
    super(`memory-log: event ${JSON.stringify(uid)} is missing required field(s): ${missing.join(', ')}`)
    this.name = 'IngestContractError'
  }
}

export class WorkspaceWallError extends Error {
  constructor(detail: string) {
    super(`memory-log: workspace wall: ${detail}`)
    this.name = 'WorkspaceWallError'
  }
}

// ── Failure bookkeeping ─────────────────────────────────────────────────────

/** True when retrying the same event can never succeed (drop it and move on). */
export function isDeterministicFailure(err: unknown): boolean {
  if (err instanceof LogRedactionError || err instanceof IngestContractError || err instanceof WorkspaceWallError) return true
  return err instanceof Error && err.message.startsWith('memory-log:')
}

function errorCode(err: unknown): string {
  if (err instanceof LogRedactionError) return `redaction:${err.code}`
  if (err instanceof IngestContractError) return 'contract'
  if (err instanceof WorkspaceWallError) return 'workspace_wall'
  const code = (err as { code?: unknown })?.code
  return typeof code === 'string' ? code.slice(0, 40) : 'error'
}

/** Short, content-free message: our own errors never carry input; others are cut. */
function errorText(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err)
  return m.replace(/\s+/g, ' ').slice(0, 300)
}

export function recordIngestError(db: Database.Database, source: string, file: string | null, uid: string | null, err: unknown): void {
  try {
    db.prepare(`INSERT INTO memory_ingest_errors (source, file, uid, code, error) VALUES (?, ?, ?, ?, ?)`)
      .run(source, file, uid, errorCode(err), errorText(err))
  } catch (e) {
    console.warn('[memory-log] could not record an ingest error:', (e as Error).message)
  }
  console.warn(`[memory-log] ${source}${file ? ` → ${file}` : ''}: not stored${uid ? ` (${uid})` : ''}: ${errorCode(err)}`)
}

// ── Cursors ─────────────────────────────────────────────────────────────────

export interface CursorRow {
  source: string; cursor: string; updated_at: string; rows_read: number; events_written: number
  skipped: number; errors: number; consecutive_failures: number; last_skip_reason: string | null
  last_error: string | null; last_error_at: string | null
}

export function readCursor(db: Database.Database, source: string): string {
  const r = db.prepare('SELECT cursor FROM memory_ingest_cursors WHERE source = ?').get(source) as { cursor: string } | undefined
  return r?.cursor ?? ''
}

export interface SourceTally { rows: number; written: number; skipped: number; errors: number; skipReason?: string | null }

/** Move a source's cursor and add to its counters (one statement, so a crash leaves either both or neither). */
export function advanceCursor(db: Database.Database, source: string, cursor: string, t: SourceTally): void {
  db.prepare(
    `INSERT INTO memory_ingest_cursors (source, cursor, updated_at, rows_read, events_written, skipped, errors, consecutive_failures, last_skip_reason)
     VALUES (@source, @cursor, strftime('%Y-%m-%dT%H:%M:%fZ','now'), @rows, @written, @skipped, @errors, 0, @skipReason)
     ON CONFLICT(source) DO UPDATE SET
       cursor = excluded.cursor, updated_at = excluded.updated_at,
       rows_read = rows_read + excluded.rows_read, events_written = events_written + excluded.events_written,
       skipped = skipped + excluded.skipped, errors = errors + excluded.errors, consecutive_failures = 0,
       last_skip_reason = COALESCE(excluded.last_skip_reason, last_skip_reason)`,
  ).run({ source, cursor, rows: t.rows, written: t.written, skipped: t.skipped, errors: t.errors, skipReason: t.skipReason ?? null })
}

/** A storage failure: the cursor stays where it is, the failure is counted. */
export function noteSourceFailure(db: Database.Database, source: string, err: unknown): void {
  try {
    db.prepare(
      `INSERT INTO memory_ingest_cursors (source, cursor, errors, consecutive_failures, last_error, last_error_at)
       VALUES (@source, '', 1, 1, @err, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(source) DO UPDATE SET errors = errors + 1, consecutive_failures = consecutive_failures + 1,
         last_error = excluded.last_error, last_error_at = excluded.last_error_at`,
    ).run({ source, err: `${errorCode(err)}: ${errorText(err)}` })
  } catch (e) {
    console.warn('[memory-log] could not record a source failure:', (e as Error).message)
  }
  console.warn(`[memory-log] ${source}: write failed, will retry next tick: ${errorCode(err)}`)
}

// ── Writing ────────────────────────────────────────────────────────────────

export interface WriteOutcome { written: number; errors: number }

/** Thrown out of writeRouted when storage itself failed: the caller must NOT move its cursor. */
export class StorageFailure extends Error {
  constructor(readonly cause: unknown) {
    super('memory-log: storage failure')
    this.name = 'StorageFailure'
  }
}

/**
 * Write a batch of routed events: grouped by file, one transaction per file.
 * If a file's batch fails on a deterministic error, its events are retried one
 * by one so only the bad event is dropped (and recorded). A storage error
 * throws `StorageFailure` (nothing about the cursor may move).
 */
export function writeRouted(db: Database.Database, source: string, routed: Routed[]): WriteOutcome {
  const out: WriteOutcome = { written: 0, errors: 0 }
  const groups = new Map<string, { file: MemoryFileRef; events: MemoryEventInput[] }>()
  for (const r of routed) {
    let key: string
    try {
      const file = toMemoryFileRef(r.file)
      key = fileKey(file)
      const missing = checkIngestEvent(r.event)
      if (missing.length) throw new IngestContractError(missing, String(r.event?.uid ?? ''))
      if (!kindAllowedInFile(r.event.kind, file.kind)) throw new WorkspaceWallError(`kind ${r.event.kind} may not go to a ${file.kind} file`)
      if (!groups.has(key)) groups.set(key, { file, events: [] })
      groups.get(key)!.events.push(r.event)
    } catch (err) {
      out.errors++
      recordIngestError(db, source, null, String(r.event?.uid ?? '') || null, err)
    }
  }
  for (const [key, g] of groups) {
    try {
      out.written += appendEvents(g.file, g.events).filter(x => x.inserted).length
      continue
    } catch (err) {
      if (!isDeterministicFailure(err)) throw new StorageFailure(err)
    }
    for (const ev of g.events) {
      try {
        out.written += appendEvents(g.file, [ev]).filter(x => x.inserted).length
      } catch (err) {
        if (!isDeterministicFailure(err)) throw new StorageFailure(err)
        out.errors++
        recordIngestError(db, source, key, ev.uid, err)
      }
    }
  }
  return out
}

/**
 * The checked writer for in-process hooks (chat undo/clear, setting changes):
 * write events to ONE workspace file, refusing the whole call when any event
 * names a card that lives in another workspace (or a card that does not exist).
 * The workspace comes from the caller's server-side state, never from the
 * events' text.
 */
export function appendScopedEvents(db: Database.Database, workspace: string, events: MemoryEventInput[], source = 'hook'): WriteOutcome {
  const ctx = makeContext(db)
  const ws = ctx.knownWorkspace(workspace)
  if (!ws) throw new WorkspaceWallError(`invalid or unknown workspace ${JSON.stringify(workspace)}`)
  for (const ev of events) {
    if (ev.card_id === null || ev.card_id === undefined) continue
    const home = ctx.cardWorkspace(ev.card_id)
    if (home !== ws) throw new WorkspaceWallError(`card #${ev.card_id} is not in workspace ${ws}`)
  }
  return writeRouted(db, source, events.map(event => ({ file: wsFile(ws), event })))
}
