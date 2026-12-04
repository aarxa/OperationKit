/**
 * The event-log ingest tick (obj 902181, EVENT-LOG-MEMORY.md §5 "tick.ts").
 *
 * Host only (started from index.ts after the scratch-instance check, so a
 * scratch copy never runs it), every 15 s, and a no-op unless
 * `settings.memory_log_enabled = '1'` (§13 step 1, shadow ingest: nothing reads
 * the log yet). Each tick reads ONE batch per source from its cursor, so the
 * same code run from cursor 0 is the backfill.
 *
 * Status for operators: `memoryIngestStatus()` (cursor rows with their error
 * counters + the newest not-stored events). The Health panel (card 902191)
 * reads the same tables.
 */
import type Database from 'better-sqlite3'
import { getDb } from '../../../db/index.js'
import { TRANSCRIPT_DIR } from '../../../config.js'
import { makeContext, type CursorRow } from './core.js'
import { runTableIngester, type IngestRun, type TableIngester } from './driver.js'
import { BOARD_INGESTERS } from './sources-board.js'
import { OPS_INGESTERS } from './sources-ops.js'
import { CHAT_INGESTERS } from './sources-chat.js'
import { DECISION_INGESTERS } from './sources-decisions.js'
import { runTranscriptIngest, type TranscriptRun } from './transcripts.js'
import { memoryLogEnabled } from './settings.js'
import { memoryIndexEnabled, refreshAllIndexes } from '../index-layer.js'

export const MEMORY_INGEST_TICK_MS = 15_000

/** Every table ingester, in backfill order (§5: audits and activity first, then chat, then decisions and rules). */
export const TABLE_INGESTERS: TableIngester[] = [...BOARD_INGESTERS, ...OPS_INGESTERS, ...CHAT_INGESTERS, ...DECISION_INGESTERS]

export interface IngestTickResult {
  tables: IngestRun[]
  transcripts: TranscriptRun | null
}

/** One pass over every source (ignores the switch; the caller decides). */
export function runMemoryIngestOnce(db: Database.Database, opts: { transcriptDir?: string | null; limit?: number } = {}): IngestTickResult {
  const ctx = makeContext(db)
  const tables = TABLE_INGESTERS.map(ing => runTableIngester(db, ing, { limit: opts.limit, ctx }))
  const dir = opts.transcriptDir === undefined ? TRANSCRIPT_DIR : opts.transcriptDir
  const transcripts = dir ? runTranscriptIngest(db, { dir, ctx }) : null
  return { tables, transcripts }
}

export interface MemoryIngestStatus {
  enabled: boolean
  sources: CursorRow[]
  recent_errors: Array<{ id: number; source: string; file: string | null; uid: string | null; code: string; error: string; at: string }>
}

export function memoryIngestStatus(db: Database.Database = getDb()): MemoryIngestStatus {
  const sources = db.prepare(`SELECT * FROM memory_ingest_cursors WHERE source NOT LIKE 'transcript:%' ORDER BY source`).all() as CursorRow[]
  const t = db.prepare(
    `SELECT 'transcripts' AS source, '' AS cursor, MAX(updated_at) AS updated_at, COALESCE(SUM(rows_read),0) AS rows_read,
            COALESCE(SUM(events_written),0) AS events_written, COALESCE(SUM(skipped),0) AS skipped, COALESCE(SUM(errors),0) AS errors,
            COALESCE(MAX(consecutive_failures),0) AS consecutive_failures, NULL AS last_skip_reason, MAX(last_error) AS last_error, MAX(last_error_at) AS last_error_at
       FROM memory_ingest_cursors WHERE source LIKE 'transcript:%'`,
  ).get() as CursorRow
  if (t.updated_at) sources.push(t)
  const recent_errors = db.prepare('SELECT * FROM memory_ingest_errors ORDER BY id DESC LIMIT 50').all() as MemoryIngestStatus['recent_errors']
  return { enabled: memoryLogEnabled(db), sources, recent_errors }
}

let timer: ReturnType<typeof setInterval> | null = null
let running = false

/** Host only (index.ts). Each tick checks the switch first, so turning it on or off needs no restart. */
export function startMemoryIngest(): void {
  if (timer) return
  const tick = () => {
    if (running) return
    running = true
    try {
      const db = getDb()
      if (!memoryLogEnabled(db)) return
      runMemoryIngestOnce(db)
      // The derived index (obj 902186) follows the log: one incremental batch per file per tick.
      if (memoryIndexEnabled()) {
        for (const r of refreshAllIndexes()) {
          if ('error' in r) console.warn(`[memory-log] index refresh failed for ${r.file}:`, r.error)
        }
      }
    } catch (err) {
      console.warn('[memory-log] ingest tick failed:', err instanceof Error ? err.message : err)
    } finally {
      running = false
    }
  }
  timer = setInterval(tick, MEMORY_INGEST_TICK_MS)
  timer.unref?.()
}

export function stopMemoryIngest(): void {
  if (timer) clearInterval(timer)
  timer = null
}
