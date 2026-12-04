#!/usr/bin/env tsx
/**
 * Rebuild a bot's derived open-loops list and server journal lines from the
 * event log (obj 902187, docs/design/EVENT-LOG-MEMORY.md §10 + §13 step 5).
 *
 *   tsx src/scripts/memory-rebuild-notes.ts --workspace operationkit --bot operation-kit-dev          # dry run: prints the result
 *   tsx src/scripts/memory-rebuild-notes.ts --workspace operationkit --bot operation-kit-dev --apply  # writes
 *
 * `--apply` writes only when the bot is on `settings.memory_derived_notes_bots`.
 * Nothing outside the derived block of open-loops.md and the server's own
 * journal lines is changed; the knowledge-base location is never changed.
 */
import { initDb } from '../db/index.js'
import { rebuildBotNotesFor } from '../services/memory-log/rebuild-notes.js'

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? (process.argv[i + 1] ?? null) : null
}

const workspace = arg('workspace')?.trim()
const bot = arg('bot')?.trim()
const apply = process.argv.includes('--apply')
if (!workspace || !bot) {
  console.error('usage: memory-rebuild-notes --workspace <slug> --bot <chat slug> [--apply]')
  process.exit(2)
}

initDb()
const r = rebuildBotNotesFor(bot, workspace, { dryRun: !apply })
if (!r.ok) {
  console.error(`not rebuilt: ${r.reason}`)
  process.exit(1)
}
console.log(`${r.dryRun ? 'DRY RUN' : 'APPLIED'}: ${r.openLoops.rel} ${r.openLoops.changed ? 'changed' : 'unchanged'} (${r.openLoops.loops} loops${r.openLoops.absent.length ? `, ${r.openLoops.absent.length} cards not in the log` : ''}); ${r.journal.rel} ${r.journal.changed ? 'changed' : 'unchanged'} (+${r.journal.added} lines, ${r.journal.updated} updated)`)
if (r.dryRun) {
  console.log(`\n----- ${r.openLoops.rel} -----\n${r.openLoops.text}`)
  console.log(`----- ${r.journal.rel} -----\n${r.journal.text}`)
}
