#!/usr/bin/env tsx
/**
 * Backfill one workspace's event log from existing history and vault notes
 * (obj 902189, docs/design/EVENT-LOG-MEMORY.md §5 "Backfill", §6 "Vault backfill").
 *
 *   tsx src/scripts/memory-log-backfill.ts --workspace operationkit                       # dry run: counts + a redacted sample
 *   tsx src/scripts/memory-log-backfill.ts --workspace operationkit --source notes          # one source (history | notes | meetings)
 *   tsx src/scripts/memory-log-backfill.ts --workspace operationkit --kb /tmp/vault-copy    # read notes from a copy
 *   tsx src/scripts/memory-log-backfill.ts --workspace operationkit --apply                 # write
 *
 * DRY RUN unless --apply: nothing is written, no memory file is created. --apply
 * needs settings.memory_log_enabled = '1' (meetings also memory_call_ingest_enabled);
 * a second --apply writes nothing new. Vault notes are only read: never changed,
 * moved or deleted, and the knowledge-base location is never changed.
 *
 * Other flags: --history-source <ingester> (repeatable), --max-rows <n>,
 * --sample <n>, --granola-api (look meeting notes up in Granola first; needs
 * GRANOLA_API_KEY), --json.
 */
import { initDb } from '../db/index.js'
import { BACKFILL_SOURCES, formatBackfillReport, runBackfill, type BackfillSource } from '../services/memory-log/backfill/run.js'
import type { GranolaFetcher } from '../services/memory-log/backfill/vault-meetings.js'

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? (process.argv[i + 1] ?? null) : null
}
function args(name: string): string[] {
  return process.argv.flatMap((a, i) => (a === `--${name}` && process.argv[i + 1] ? [process.argv[i + 1]] : []))
}

const workspace = arg('workspace')?.trim()
const sources = args('source') as BackfillSource[]
if (!workspace || sources.some(s => !(BACKFILL_SOURCES as readonly string[]).includes(s))) {
  console.error(`usage: memory-log-backfill --workspace <slug> [--source ${BACKFILL_SOURCES.join('|')}]… [--kb <knowledge base folder>] [--apply] [--json]`)
  process.exit(2)
}

let granola: GranolaFetcher | null = null
if (process.argv.includes('--granola-api')) {
  if (!process.env.GRANOLA_API_KEY) {
    console.error('--granola-api needs GRANOLA_API_KEY in the environment')
    process.exit(2)
  }
  const { getMeeting } = await import('../services/granola-client.js')
  granola = async id => {
    try { return await getMeeting(id) } catch { return null }
  }
}

initDb()
const report = await runBackfill({
  workspace,
  sources,
  apply: process.argv.includes('--apply'),
  kbRoot: arg('kb') ?? undefined,
  sampleSize: arg('sample') !== null ? Number(arg('sample')) : undefined,
  historySources: args('history-source'),
  maxRows: arg('max-rows') !== null ? Number(arg('max-rows')) : undefined,
  granola,
})
process.stdout.write(process.argv.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : formatBackfillReport(report))
process.exit(report.refused ? 1 : 0)
