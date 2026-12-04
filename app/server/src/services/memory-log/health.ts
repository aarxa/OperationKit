/**
 * Memory health: counts and freshness of the event log (obj 902191,
 * docs/design/EVENT-LOG-MEMORY.md §16 "Health panel").
 *
 * COUNTS ONLY. Nothing here returns an event title, body, meta, call title,
 * company, speaker or segment text: the log holds client and prospect call
 * transcripts and chat text, and the health view must never render any of it.
 * `memory-health.test.ts` seeds placeholder transcript words and asserts none of
 * them appears anywhere in the JSON.
 *
 * Sources, all read-only:
 *   - each workspace's memory file (`<ws>.db`) and, only for a caller who may see
 *     restricted calls, its `<ws>.restricted.db` — opened with `openMemoryReader`;
 *   - the main DB's `memory_query_log` (search / read / SQL counts, errors, p95);
 *   - the main DB's ingest bookkeeping `memory_ingest_cursors` and
 *     `memory_ingest_errors` (card 902181, created by initDb). Every read still
 *     checks the table exists, so a database without them (an older copy opened
 *     by a script) reports `available: false` instead of failing.
 *
 * Scope: the caller's workspaces only (`MemoryHealthScope`, built by the route
 * from the caller, never from a free parameter). Install-wide data (the ingest
 * sources, which are per source and not per workspace; errors with no file;
 * person files; memory files with no workspace row) is returned only when
 * `install` is true, i.e. for an admin.
 */
import type Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import { MEMORY_EVENT_KIND_GROUPS } from '../../../../shared/memory-log.js'
import { readSetting } from '../../lib/install-defaults.js'
import { memoryDir, memoryFilePath, openMemoryReader, toMemoryFileRef } from './store.js'
import { memoryToolsEnabled } from './access.js'

// ── Shape ───────────────────────────────────────────────────────────────────

export interface MemoryHealthScope {
  /** Workspaces whose counts the caller may see. */
  workspaces: string[]
  /** Also count `<ws>.restricted.db` (an admin in the browser only). */
  restricted: boolean
  /** Install-wide sections (admins). */
  install: boolean
}

export interface MemoryHealthOptions {
  now?: Date
  /** Window for the query and ingest-error counts (default 24 h). */
  windowHours?: number
  /** Days of rows/bytes history (default 14). */
  days?: number
}

export interface FileStats { exists: boolean; bytes: number }

export interface EventStats {
  total: number
  last_occurred_at: string | null
  /** When the newest row was WRITTEN (ingest freshness). */
  last_recorded_at: string | null
  /** Seconds since the newest write; null when the file has no rows. */
  write_lag_seconds: number | null
  /** Sum of `[REDACTED:…]` markers the writer inserted, and how many rows carry at least one. */
  redactions: number
  redacted_rows: number
  truncated_rows: number
  /** Rows that correct an earlier row (`supersedes`). */
  corrections: number
  by_group: Record<string, number>
  /** Rows and stored bytes (title + body + meta) per UTC day written, oldest first, last `days` days. */
  per_day: Array<{ day: string; rows: number; bytes: number }>
}

export interface CallStats {
  total: number
  segments: number
  linked_to_cards: number
  by_meeting_type: Record<string, number>
}

export interface IngestErrorStats {
  total: number
  in_window: number
  /** Events the redactor refused (fail closed), all time / in window. */
  redaction_failures: number
  redaction_failures_in_window: number
  by_code: Record<string, number>
  last_at: string | null
}

export interface QueryStats {
  total: number
  ok: number
  refused: number
  errors: number
  p95_ms: number | null
  by_kind: Record<string, number>
  /** Refusal / error codes (rate_limited, timeout, bad_query, …), never the query text. */
  codes: Record<string, number>
}

export interface WorkspaceMemoryHealth {
  workspace: string
  file: FileStats
  events: EventStats
  calls: CallStats
  /** Restricted-call file: counts for a caller who may see it, else only `visible: false`. */
  restricted: { visible: false } | ({ visible: true; file: FileStats; events: number; calls: number; segments: number })
  digests: number
  purges: number
  /** The per-file `ingest_cursors` table (§4), if anything has written it. */
  file_cursors: Array<{ source: string; cursor: string; updated_at: string }>
  ingest_errors: IngestErrorStats | null
  queries: QueryStats
}

export type IngestSourceState = 'not_started' | 'failing' | 'idle' | 'advancing'

export interface IngestSourceHealth {
  source: string
  cursor: string
  updated_at: string | null
  lag_seconds: number | null
  rows_read: number
  events_written: number
  skipped: number
  errors: number
  consecutive_failures: number
  /** The error CODE only (text before the first ':'), never the message. */
  last_error_code: string | null
  last_error_at: string | null
  state: IngestSourceState
}

export interface MemoryHealthInstall {
  log_enabled: boolean
  tools_enabled: boolean
  ingest: {
    available: boolean
    sources: IngestSourceHealth[]
    /** Backfill = the ingesters run from cursor 0 (§5). Summary of the source states. */
    backfill: { sources: number; not_started: number; failing: number; idle: number; advancing: number }
    /** Errors with no target file (contract / wall refusals before routing) + person-file errors. */
    unscoped_errors: IngestErrorStats | null
  }
  person_files: { count: number; bytes: number }
  /** Memory files on disk whose workspace no longer exists in `workspaces`. */
  files_without_workspace: string[]
}

export interface MemoryHealthReport {
  generated_at: string
  window_hours: number
  days: number
  workspaces: WorkspaceMemoryHealth[]
  install: MemoryHealthInstall | null
}

/** A source whose cursor has not moved for this long is `idle` (40 ingest ticks of 15 s). */
export const INGEST_IDLE_AFTER_SECONDS = 600

// ── Helpers ─────────────────────────────────────────────────────────────────

function fileStats(file: string): FileStats {
  let bytes = 0
  let exists = false
  for (const f of [file, `${file}-wal`]) {
    try {
      const st = fs.statSync(f)
      bytes += st.size
      if (f === file) exists = true
    } catch { /* not there */ }
  }
  return { exists, bytes }
}

function tableExists(db: Database.Database, name: string): boolean {
  try {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name)
  } catch { return false }
}

function secondsSince(iso: string | null | undefined, now: Date): number | null {
  if (!iso) return null
  // SQLite datetime('now') has no zone; treat it as UTC.
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso.replace(' ', 'T')}Z`)
  if (Number.isNaN(t)) return null
  return Math.max(0, Math.round((now.getTime() - t) / 1000))
}

/** `datetime('now')`-style text (`memory_query_log.created_at`). The ingest tables store ISO-8601 with a `T`, so they get `toISOString()`. */
function sqlTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ')
}

const KIND_GROUP = new Map<string, string>(
  Object.entries(MEMORY_EVENT_KIND_GROUPS).flatMap(([g, kinds]) => (kinds as readonly string[]).map(k => [k, g] as [string, string])),
)

/** The `MEMORY_EVENT_KIND_GROUPS` group of a kind; a kind added later by another card counts as `other`. */
function groupOf(kind: string): string {
  return KIND_GROUP.get(kind) ?? 'other'
}

function emptyEvents(): EventStats {
  return {
    total: 0, last_occurred_at: null, last_recorded_at: null, write_lag_seconds: null, redactions: 0, redacted_rows: 0,
    truncated_rows: 0, corrections: 0, by_group: {}, per_day: [],
  }
}

function eventStats(db: Database.Database, now: Date, days: number): EventStats {
  const s = db.prepare(
    `SELECT COUNT(*) AS total, MAX(occurred_at) AS last_occurred_at, MAX(recorded_at) AS last_recorded_at,
            COALESCE(SUM(redactions), 0) AS redactions, COALESCE(SUM(redactions > 0), 0) AS redacted_rows,
            COALESCE(SUM(body_truncated), 0) AS truncated_rows, COALESCE(SUM(supersedes IS NOT NULL), 0) AS corrections
       FROM events`,
  ).get() as { total: number; last_occurred_at: string | null; last_recorded_at: string | null; redactions: number; redacted_rows: number; truncated_rows: number; corrections: number }
  const by_group: Record<string, number> = {}
  for (const r of db.prepare('SELECT kind, COUNT(*) AS n FROM events GROUP BY kind').all() as Array<{ kind: string; n: number }>) {
    const g = groupOf(r.kind)
    by_group[g] = (by_group[g] ?? 0) + r.n
  }
  const since = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10)
  const per_day = db.prepare(
    `SELECT substr(recorded_at, 1, 10) AS day, COUNT(*) AS rows,
            COALESCE(SUM(length(CAST(title AS BLOB)) + length(CAST(body AS BLOB)) + length(CAST(meta AS BLOB))), 0) AS bytes
       FROM events WHERE substr(recorded_at, 1, 10) >= ? GROUP BY day ORDER BY day`,
  ).all(since) as Array<{ day: string; rows: number; bytes: number }>
  return { ...s, write_lag_seconds: secondsSince(s.last_recorded_at, now), by_group, per_day }
}

function callStats(db: Database.Database): CallStats {
  const c = db.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(segment_count), 0) AS segments,
            (SELECT COUNT(DISTINCT call_id) FROM call_links WHERE action = 'link') AS linked_to_cards
       FROM calls`,
  ).get() as { total: number; segments: number; linked_to_cards: number }
  const by_meeting_type: Record<string, number> = {}
  for (const r of db.prepare('SELECT meeting_type, COUNT(*) AS n FROM calls GROUP BY meeting_type').all() as Array<{ meeting_type: string; n: number }>) {
    by_meeting_type[r.meeting_type] = r.n
  }
  return { ...c, by_meeting_type }
}

const count = (db: Database.Database, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n

/**
 * Ingest errors whose target file is one of `files` (`workspace:<ws>` …), or with no file / a person file
 * when `files` is null. `since` is ISO-8601 (`memory_ingest_errors.at` is written with strftime('%Y-%m-%dT…Z')).
 */
function ingestErrorStats(main: Database.Database, files: string[] | null, since: string): IngestErrorStats | null {
  if (!tableExists(main, 'memory_ingest_errors')) return null
  const where = files === null
    ? `(file IS NULL OR file LIKE 'person:%')`
    : `file IN (${files.map(() => '?').join(',')})`
  const params = files ?? []
  const s = main.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(at >= ?), 0) AS in_window,
            COALESCE(SUM(code LIKE 'redaction:%'), 0) AS redaction_failures,
            COALESCE(SUM(code LIKE 'redaction:%' AND at >= ?), 0) AS redaction_failures_in_window,
            MAX(at) AS last_at
       FROM memory_ingest_errors WHERE ${where}`,
  ).get(since, since, ...params) as Omit<IngestErrorStats, 'by_code'>
  const by_code: Record<string, number> = {}
  for (const r of main.prepare(`SELECT code, COUNT(*) AS n FROM memory_ingest_errors WHERE ${where} GROUP BY code ORDER BY n DESC LIMIT 20`).all(...params) as Array<{ code: string; n: number }>) {
    by_code[r.code] = r.n
  }
  return { ...s, by_code }
}

function percentile95(sorted: number[]): number | null {
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
}

function queryStats(main: Database.Database, workspace: string, since: string): QueryStats {
  const empty: QueryStats = { total: 0, ok: 0, refused: 0, errors: 0, p95_ms: null, by_kind: {}, codes: {} }
  if (!tableExists(main, 'memory_query_log')) return empty
  const rows = main.prepare(
    `SELECT kind, outcome, code, ms FROM memory_query_log WHERE workspace = ? AND created_at >= ? ORDER BY id DESC LIMIT 20000`,
  ).all(workspace, since) as Array<{ kind: string; outcome: string; code: string | null; ms: number }>
  const out = { ...empty, by_kind: {} as Record<string, number>, codes: {} as Record<string, number> }
  const ms: number[] = []
  for (const r of rows) {
    out.total++
    if (r.outcome === 'ok') out.ok++
    else if (r.outcome === 'refused') out.refused++
    else out.errors++
    out.by_kind[r.kind] = (out.by_kind[r.kind] ?? 0) + 1
    if (r.code) out.codes[r.code] = (out.codes[r.code] ?? 0) + 1
    if (r.outcome === 'ok') ms.push(r.ms)
  }
  out.p95_ms = percentile95(ms.sort((a, b) => a - b))
  return out
}

function withReader<T>(file: Parameters<typeof openMemoryReader>[0], fn: (db: Database.Database) => T, fallback: T): T {
  const db = openMemoryReader(file)
  if (!db) return fallback
  try { return fn(db) } finally { db.close() }
}

// ── Per workspace ───────────────────────────────────────────────────────────

export function workspaceMemoryHealth(
  main: Database.Database,
  workspace: string,
  opts: { restricted: boolean; now: Date; windowHours: number; days: number },
): WorkspaceMemoryHealth {
  const ref = toMemoryFileRef({ kind: 'workspace', workspace })
  const cutoff = new Date(opts.now.getTime() - opts.windowHours * 3_600_000)
  const base = withReader(ref, db => ({
    events: eventStats(db, opts.now, opts.days),
    calls: callStats(db),
    digests: count(db, 'digests'),
    purges: count(db, 'purges'),
    file_cursors: db.prepare('SELECT source, cursor, updated_at FROM ingest_cursors ORDER BY source').all() as WorkspaceMemoryHealth['file_cursors'],
  }), {
    events: emptyEvents(),
    calls: { total: 0, segments: 0, linked_to_cards: 0, by_meeting_type: {} },
    digests: 0, purges: 0, file_cursors: [],
  })

  let restricted: WorkspaceMemoryHealth['restricted'] = { visible: false }
  if (opts.restricted) {
    const rref = toMemoryFileRef({ kind: 'restricted', workspace })
    const counts = withReader(rref, db => ({
      events: count(db, 'events'), calls: count(db, 'calls'), segments: count(db, 'call_segments'),
    }), { events: 0, calls: 0, segments: 0 })
    restricted = { visible: true, file: fileStats(memoryFilePath(rref)), ...counts }
  }

  const errorFiles = opts.restricted ? [`workspace:${workspace}`, `restricted:${workspace}`] : [`workspace:${workspace}`]
  return {
    workspace,
    file: fileStats(memoryFilePath(ref)),
    ...base,
    restricted,
    ingest_errors: ingestErrorStats(main, errorFiles, cutoff.toISOString()),
    queries: queryStats(main, workspace, sqlTime(cutoff)),
  }
}

// ── Install-wide (admins) ───────────────────────────────────────────────────

/** Same switch as the ingester (card 902181): env CC_MEMORY_LOG_ENABLED wins, else settings.memory_log_enabled. */
export function memoryLogEnabledSetting(db?: Database.Database): boolean {
  const env = (process.env.CC_MEMORY_LOG_ENABLED || '').trim()
  if (env) return env === '1'
  return readSetting('memory_log_enabled', db) === '1'
}

interface CursorRowLike {
  source: string; cursor: string | null; updated_at: string | null; rows_read: number | null; events_written: number | null
  skipped: number | null; errors: number | null; consecutive_failures: number | null; last_error: string | null; last_error_at: string | null
}

export function ingestSourceState(row: { updated_at: string | null; rows_read: number; consecutive_failures: number }, now: Date): IngestSourceState {
  if (row.consecutive_failures > 0) return 'failing'
  if (!row.updated_at || row.rows_read === 0) return 'not_started'
  const lag = secondsSince(row.updated_at, now)
  return lag !== null && lag > INGEST_IDLE_AFTER_SECONDS ? 'idle' : 'advancing'
}

function ingestSources(main: Database.Database, now: Date): IngestSourceHealth[] {
  if (!tableExists(main, 'memory_ingest_cursors')) return []
  const rows = main.prepare(
    `SELECT source, cursor, updated_at, rows_read, events_written, skipped, errors, consecutive_failures, last_error, last_error_at
       FROM memory_ingest_cursors WHERE source NOT LIKE 'transcript:%'
     UNION ALL
     SELECT 'transcripts', '', MAX(updated_at), SUM(rows_read), SUM(events_written), SUM(skipped), SUM(errors),
            MAX(consecutive_failures), MAX(last_error), MAX(last_error_at)
       FROM memory_ingest_cursors WHERE source LIKE 'transcript:%' HAVING COUNT(*) > 0
     ORDER BY source`,
  ).all() as CursorRowLike[]
  return rows.map(r => {
    const base = {
      source: r.source,
      cursor: r.cursor ?? '',
      updated_at: r.updated_at,
      lag_seconds: secondsSince(r.updated_at, now),
      rows_read: Number(r.rows_read ?? 0),
      events_written: Number(r.events_written ?? 0),
      skipped: Number(r.skipped ?? 0),
      errors: Number(r.errors ?? 0),
      consecutive_failures: Number(r.consecutive_failures ?? 0),
      last_error_code: r.last_error ? r.last_error.split(':')[0].trim().slice(0, 40) || null : null,
      last_error_at: r.last_error_at,
    }
    return { ...base, state: ingestSourceState(base, now) }
  })
}

function personFiles(): { count: number; bytes: number } {
  const dir = path.join(memoryDir(), 'people')
  let n = 0
  let bytes = 0
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/^\d+\.db$/.test(f)) continue
      n++
      bytes += fileStats(path.join(dir, f)).bytes
    }
  } catch { /* no folder yet */ }
  return { count: n, bytes }
}

function filesWithoutWorkspace(main: Database.Database): string[] {
  let names: string[]
  try { names = fs.readdirSync(memoryDir()) } catch { return [] }
  const known = new Set((main.prepare('SELECT slug FROM workspaces').all() as Array<{ slug: string }>).map(r => r.slug))
  const out = new Set<string>()
  for (const f of names) {
    const m = /^([a-z0-9][a-z0-9_-]{0,63})(?:\.restricted)?\.db$/.exec(f)
    if (m && !known.has(m[1])) out.add(m[1])
  }
  return [...out].sort()
}

export function installMemoryHealth(main: Database.Database, now: Date, windowHours: number): MemoryHealthInstall {
  const sources = ingestSources(main, now)
  const since = new Date(now.getTime() - windowHours * 3_600_000).toISOString()
  const tally = (s: IngestSourceState) => sources.filter(x => x.state === s).length
  return {
    log_enabled: memoryLogEnabledSetting(main),
    tools_enabled: memoryToolsEnabled(main),
    ingest: {
      available: tableExists(main, 'memory_ingest_cursors'),
      sources,
      backfill: { sources: sources.length, not_started: tally('not_started'), failing: tally('failing'), idle: tally('idle'), advancing: tally('advancing') },
      unscoped_errors: ingestErrorStats(main, null, since),
    },
    person_files: personFiles(),
    files_without_workspace: filesWithoutWorkspace(main),
  }
}

// ── Report ──────────────────────────────────────────────────────────────────

export function memoryHealthReport(main: Database.Database, scope: MemoryHealthScope, opts: MemoryHealthOptions = {}): MemoryHealthReport {
  const now = opts.now ?? new Date()
  const windowHours = Math.min(Math.max(Math.floor(opts.windowHours ?? 24), 1), 24 * 30)
  const days = Math.min(Math.max(Math.floor(opts.days ?? 14), 1), 90)
  const workspaces = [...new Set(scope.workspaces)].sort().map(ws =>
    workspaceMemoryHealth(main, ws, { restricted: scope.restricted, now, windowHours, days }))
  return {
    generated_at: now.toISOString(),
    window_hours: windowHours,
    days,
    workspaces,
    install: scope.install ? installMemoryHealth(main, now, windowHours) : null,
  }
}
