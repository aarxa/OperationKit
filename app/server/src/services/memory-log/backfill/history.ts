/**
 * Board history → event log, for ONE workspace (obj 902181's ingesters, run as the
 * §5 backfill by obj 902189).
 *
 * The live tick already starts every source at cursor 0, so with
 * `memory_log_enabled = '1'` it IS a backfill, for every workspace at once. This
 * walks the same table ingesters from the start with a LOCAL cursor and keeps
 * only the events routed to `memory/<ws>.db`, so an operator can see (dry run)
 * and load (apply) one workspace before turning the tick on. It never reads or
 * moves the tick's cursors in `memory_ingest_cursors`, and writes through the
 * same `writeRouted` → `appendEvents` (redacting, uid-idempotent) as the tick.
 *
 * Not covered here, on purpose: session transcripts (the tick tails each file
 * from byte 0 with its own per-file cursor) and bot chats (they go to person
 * files, never to a workspace file, §4).
 */
import type Database from 'better-sqlite3'
import type { MemoryEventInput } from '../../../../../shared/memory-log.js'
import type { IngestContext } from '../ingest/core.js'
import type { TableIngester } from '../ingest/driver.js'
import { bump } from './common.js'

export interface HistoryWalk {
  source: string
  rows: number
  skipped: Record<string, number>
}

const BATCH = 1_000

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name)
}

/**
 * Walk one ingester's table from its first row and hand `onBatch` the events it
 * maps to this workspace's file, one batch at a time (a big table is never held
 * in memory whole). `maxRows` bounds the walk (reported as cut, never silently).
 */
export function walkHistorySource(
  db: Database.Database,
  ing: TableIngester,
  workspace: string,
  ctx: IngestContext,
  onBatch: (events: MemoryEventInput[]) => void,
  opts: { maxRows?: number } = {},
): HistoryWalk {
  const plan: HistoryWalk = { source: ing.source, rows: 0, skipped: {} }
  if (!ing.tables.every(t => tableExists(db, t))) { bump(plan.skipped, 'source_table_missing'); return plan }
  const max = opts.maxRows ?? Number.POSITIVE_INFINITY
  let cursor = ''
  for (;;) {
    const rows = ing.read(db, cursor, BATCH)
    if (rows.length === 0) break
    const events: MemoryEventInput[] = []
    for (const row of rows) {
      plan.rows++
      let mapped
      try {
        mapped = ing.map(row, ctx)
      } catch {
        bump(plan.skipped, 'map_error')
        continue
      }
      if (!Array.isArray(mapped)) { bump(plan.skipped, mapped.skip); continue }
      for (const r of mapped) {
        if (r.file.kind === 'workspace' && r.file.workspace === workspace) events.push(r.event)
        else bump(plan.skipped, r.file.kind === 'person' ? 'person_file_event' : 'other_workspace_event')
      }
    }
    if (events.length) onBatch(events)
    cursor = ing.cursorOf(rows[rows.length - 1])
    if (plan.rows >= max) { bump(plan.skipped, 'stopped_at_max_rows'); break }
  }
  return plan
}
