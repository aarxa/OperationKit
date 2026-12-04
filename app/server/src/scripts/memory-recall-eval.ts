/**
 * Memory recall eval (obj 902191, docs/design/EVENT-LOG-MEMORY.md §16): does a search of the
 * event log return the known source event for each question, keep the workspace wall and the
 * call-privacy rules, and does a regenerated note still cite its source?
 *
 *   cd app && npx tsx server/src/scripts/memory-recall-eval.ts [--dir docs/evals/memory-recall]
 *       [--out report.md] [--json result.json]
 *
 * Exit 0 = every question and note line passed, 1 = something failed, 2 = bad arguments/spec.
 * The fixture log is seeded into a throwaway temp folder (main DB included); the live database
 * and the real memory folder are never opened. CI runs the same eval through
 * services/memory-log/recall-eval.test.ts.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

// Throwaway main DB + memory folder BEFORE anything imports the store or the DB module.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memory-recall-eval-'))
process.env.DB_PATH = path.join(tmp, 'eval.db')
process.env.CC_MEMORY_DIR = path.join(tmp, 'memory')

const { loadRecallEvalSpec, runRecallEval, renderRecallEvalReport } = await import('../services/memory-log/recall-eval.js')

const dir = path.resolve(arg('dir') ?? path.join(import.meta.dirname, '../../../../docs/evals/memory-recall'))
let code = 0
try {
  const result = runRecallEval(loadRecallEvalSpec(dir), { memoryDir: path.join(tmp, 'memory') })
  const report = renderRecallEvalReport(result)
  process.stdout.write(report)
  const out = arg('out')
  if (out) fs.writeFileSync(out, report)
  const json = arg('json')
  if (json) fs.writeFileSync(json, JSON.stringify(result, null, 2))
  code = result.passed ? 0 : 1
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  code = 2
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
