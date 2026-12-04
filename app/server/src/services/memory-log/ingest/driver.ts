/**
 * The generic table ingester (obj 902181, EVENT-LOG-MEMORY.md §5): read rows
 * after the source's cursor, map each one to routed events, write them, then
 * move the cursor. See core.ts for the failure rules.
 */
import type Database from 'better-sqlite3'
import {
  StorageFailure,
  advanceCursor,
  makeContext,
  noteSourceFailure,
  readCursor,
  recordIngestError,
  writeRouted,
  type IngestContext,
  type Routed,
} from './core.js'

export type Row = Record<string, unknown>

/** What a mapper returns: events to write, or a reason the row is not logged (counted, not an error). */
export type MapResult = Routed[] | { skip: string }

export interface TableIngester {
  /** Cursor key (also the `source` in the error log). */
  source: string
  /** Tables that must exist for this ingester to run (an older DB simply skips it). */
  tables: string[]
  /** Up to `limit` rows after `cursor`, in cursor order. */
  read(db: Database.Database, cursor: string, limit: number): Row[]
  /** The cursor value just past `row`. */
  cursorOf(row: Row): string
  map(row: Row, ctx: IngestContext): MapResult
}

export interface IngestRun {
  source: string
  rows: number
  written: number
  skipped: number
  errors: number
  /** Storage failed: nothing moved, retried next tick. */
  failed: boolean
  cursor: string
}

export const DEFAULT_BATCH = 500

// ── Cursor shapes ──────────────────────────────────────────────────────────

/** Append-only table: cursor = last id read. */
export function byId(table: string, opts: { where?: string; columns?: string } = {}): Pick<TableIngester, 'read' | 'cursorOf'> {
  const where = opts.where ? `AND (${opts.where})` : ''
  return {
    read: (db, cursor, limit) =>
      db.prepare(`SELECT ${opts.columns ?? '*'} FROM ${table} WHERE id > ? ${where} ORDER BY id LIMIT ?`).all(Number(cursor) || 0, limit) as Row[],
    cursorOf: row => String(row.id),
  }
}

/**
 * Finish times have one-second resolution, so two rows can finish in the same
 * second with the LOWER id committing second. Reading only rows that finished
 * at least this long ago means every row of a second is committed before the
 * cursor passes it.
 */
export const FINISH_SETTLE_SECONDS = 5

/**
 * Rows that are logged once they FINISH (a run, a wake, a deploy): cursor =
 * "<finished time>|<id>". `timeExpr` is the SQL expression for the finish time;
 * `doneWhere` says which rows are finished.
 */
export function byFinish(table: string, timeExpr: string, doneWhere: string): Pick<TableIngester, 'read' | 'cursorOf'> {
  return {
    read: (db, cursor, limit) => {
      const bar = cursor.lastIndexOf('|')
      const t = bar >= 0 ? cursor.slice(0, bar) : ''
      const id = bar >= 0 ? Number(cursor.slice(bar + 1)) || 0 : 0
      return db.prepare(
        `SELECT *, ${timeExpr} AS __t FROM ${table}
          WHERE (${doneWhere}) AND ${timeExpr} IS NOT NULL
            AND (${timeExpr} > @t OR (${timeExpr} = @t AND id > @id))
            AND datetime(${timeExpr}) <= datetime('now', '-${FINISH_SETTLE_SECONDS} seconds')
          ORDER BY ${timeExpr}, id LIMIT @limit`,
      ).all({ t, id, limit }) as Row[]
    },
    cursorOf: row => `${String(row.__t)}|${String(row.id)}`,
  }
}

// ── The run ─────────────────────────────────────────────────────────────────

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name)
}

/** One batch of one source. Never throws: every failure is recorded and visible. */
export function runTableIngester(db: Database.Database, ing: TableIngester, opts: { limit?: number; ctx?: IngestContext } = {}): IngestRun {
  const run: IngestRun = { source: ing.source, rows: 0, written: 0, skipped: 0, errors: 0, failed: false, cursor: '' }
  try {
    if (!ing.tables.every(t => tableExists(db, t))) return run
    const ctx = opts.ctx ?? makeContext(db)
    const start = readCursor(db, ing.source)
    run.cursor = start
    const rows = ing.read(db, start, opts.limit ?? DEFAULT_BATCH)
    if (rows.length === 0) return run
    const routed: Routed[] = []
    let skipReason: string | null = null
    for (const row of rows) {
      run.rows++
      let m: MapResult
      try {
        m = ing.map(row, ctx)
      } catch (err) {
        run.errors++
        recordIngestError(db, ing.source, null, `${ing.source}:${String(row.id ?? '?')}`, err)
        continue
      }
      if (Array.isArray(m)) routed.push(...m)
      else { run.skipped++; skipReason = m.skip }
    }
    const w = writeRouted(db, ing.source, routed)
    run.written = w.written
    run.errors += w.errors
    run.cursor = ing.cursorOf(rows[rows.length - 1])
    advanceCursor(db, ing.source, run.cursor, { rows: run.rows, written: run.written, skipped: run.skipped, errors: run.errors, skipReason })
  } catch (err) {
    run.failed = true
    noteSourceFailure(db, ing.source, err instanceof StorageFailure ? err.cause : err)
  }
  return run
}
