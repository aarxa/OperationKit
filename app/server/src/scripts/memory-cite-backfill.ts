#!/usr/bin/env tsx
/**
 * One-time cite backfill for ONE bot's memory files (obj 902189,
 * docs/design/EVENT-LOG-MEMORY.md §13 step 4).
 *
 *   tsx src/scripts/memory-cite-backfill.ts --workspace operationkit --bot operation-kit-dev          # dry run: the proposed cite per line
 *   tsx src/scripts/memory-cite-backfill.ts --workspace operationkit --bot operation-kit-dev --apply  # append the cites
 *
 * Apply appends `[src: …]` to each uncited line of journal.md, profile.md and
 * open-loops.md (`[src: none]` when nothing in the log matches); it never deletes
 * or rewrites a word, and first saves each changed file next to itself as
 * `<file>.pre-cite-backfill-<stamp>.bak` (restore = copy it back). --kb reads a
 * copy of the knowledge base instead of this install's.
 */
import { initDb } from '../db/index.js'
import { knowledgeBaseRoot } from '../lib/knowledge-base-root.js'
import { citeBackfillFor, formatCiteBackfill } from '../services/memory-log/backfill/cite-backfill.js'

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? (process.argv[i + 1] ?? null) : null
}

const workspace = arg('workspace')?.trim()
const bot = arg('bot')?.trim()
if (!workspace || !bot) {
  console.error('usage: memory-cite-backfill --workspace <slug> --bot <chat slug> [--kb <knowledge base folder>] [--apply] [--json]')
  process.exit(2)
}

initDb()
const r = citeBackfillFor({ workspace, bot, kbRoot: arg('kb') ?? knowledgeBaseRoot(), apply: process.argv.includes('--apply') })
process.stdout.write(process.argv.includes('--json') ? `${JSON.stringify(r, null, 2)}\n` : formatCiteBackfill(r))
process.exit(r.ok ? 0 : 1)
