#!/usr/bin/env tsx
/**
 * Check or rebuild the derived index of the event log (obj 902186,
 * docs/design/EVENT-LOG-MEMORY.md §9). The index is pointers + digests computed
 * from the log; rebuilding it never changes an event.
 *
 *   tsx src/scripts/memory-index.ts --workspace operationkit             # check only (exit 1 when it disagrees with the log)
 *   tsx src/scripts/memory-index.ts --workspace operationkit --refresh   # read new events (incremental)
 *   tsx src/scripts/memory-index.ts --workspace operationkit --rebuild   # drop and recompute from the log
 *   tsx src/scripts/memory-index.ts --all --reconcile                    # every file: rebuild where it disagrees
 *
 * `--restricted` targets `<ws>.restricted.db` instead of `<ws>.db`.
 */
import { initDb } from '../db/index.js'
import type { MemoryFileRef } from '../../../shared/memory-log.js'
import { checkIndex, indexableMemoryFiles, rebuildIndex, reconcileIndex, refreshIndex } from '../services/memory-log/index-layer.js'

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? (process.argv[i + 1] ?? null) : null
}
const flag = (name: string) => process.argv.includes(`--${name}`)

const workspace = arg('workspace')?.trim()
if (!workspace && !flag('all')) {
  console.error('usage: memory-index (--workspace <slug> [--restricted] | --all) [--refresh | --rebuild | --reconcile]')
  process.exit(2)
}

initDb()
const targets: MemoryFileRef[] = flag('all')
  ? indexableMemoryFiles()
  : [{ kind: flag('restricted') ? 'restricted' : 'workspace', workspace: workspace as string }]

let disagree = false
for (const t of targets) {
  const name = t.kind === 'restricted' ? `${t.workspace}.restricted` : (t as { workspace: string }).workspace
  if (flag('rebuild')) {
    console.log(name, JSON.stringify(rebuildIndex(t)))
  } else if (flag('refresh')) {
    let r = refreshIndex(t)
    console.log(name, JSON.stringify(r))
    while (r.more) { r = refreshIndex(t); console.log(name, JSON.stringify(r)) }
  } else if (flag('reconcile')) {
    const r = reconcileIndex(t)
    console.log(name, r.check.ok ? 'ok' : `rebuilt: ${JSON.stringify(r.rebuilt)}`)
  } else {
    const c = checkIndex(t)
    if (!c.ok) disagree = true
    console.log(name, JSON.stringify(c, null, 2))
  }
}
process.exit(disagree ? 1 : 0)
