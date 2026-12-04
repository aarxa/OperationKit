// Child process that runs ONE read-only memory_sql query (obj 902183,
// docs/design/EVENT-LOG-MEMORY.md §8 "Read-only SQL", layer 3).
//
// better-sqlite3 is synchronous and exposes no sqlite3_interrupt, so a runaway
// query (a recursive CTE that never ends, a huge sort) would freeze the server.
// The server (sql.ts) therefore runs each query here, in a short-lived process
// it SIGKILLs at the wall clock. This file is plain ESM so it starts with bare
// `node` (no TypeScript loader) and gets an empty environment (no secrets).
//
// stdin: one JSON object {file, sql, params, maxRows, maxBytes}.
//   `file` is chosen by the server from the CALLER's workspace, never by the
//   caller; the server has already run every text and plan check on `sql`.
// stdout: one JSON object {ok:true, columns, rows, row_count, truncated, truncated_by}
//   or {ok:false, code, error}.
import Database from 'better-sqlite3'

function finish(out, code = 0) {
  process.stdout.write(JSON.stringify(out), () => process.exit(code))
}

function convert(v) {
  if (typeof v === 'bigint') return v.toString()
  if (v instanceof Uint8Array) return `[blob ${v.length} bytes]`
  return v
}

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', () => {
  let job
  try { job = JSON.parse(input) } catch { return finish({ ok: false, code: 'runner_error', error: 'bad job' }, 1) }
  let db
  try {
    db = new Database(job.file, { readonly: true, fileMustExist: true })
    // Belt and braces on top of the read-only open: no writes, no schema trust.
    // Memory is capped by the OS (the parent starts this process under
    // `ulimit -v`), so a huge allocation fails here as "out of memory".
    db.pragma('query_only = ON')
    db.pragma('trusted_schema = OFF')
    const stmt = db.prepare(job.sql)
    if (!stmt.reader || !stmt.readonly) return finish({ ok: false, code: 'not_read_only', error: 'Only a read-only query that returns rows is allowed' }, 1)
    const columns = stmt.columns().map(c => c.name)
    stmt.raw(true)
    const maxRows = Math.max(1, Math.floor(Number(job.maxRows) || 500))
    const maxBytes = Math.max(1024, Math.floor(Number(job.maxBytes) || 256 * 1024))
    const rows = []
    let bytes = 0
    let truncatedBy = null
    const params = job.params
    const it = Array.isArray(params) ? stmt.iterate(...params) : params && typeof params === 'object' ? stmt.iterate(params) : stmt.iterate()
    for (const r of it) {
      if (rows.length >= maxRows) { truncatedBy = 'rows'; break }
      const row = r.map(convert)
      const size = JSON.stringify(row).length + 1
      if (bytes + size > maxBytes) { truncatedBy = 'bytes'; break }
      rows.push(row)
      bytes += size
    }
    finish({ ok: true, columns, rows, row_count: rows.length, truncated: truncatedBy !== null, truncated_by: truncatedBy })
  } catch (err) {
    const msg = err && err.message ? String(err.message) : String(err)
    const code = /out of memory|heap/i.test(msg) ? 'memory_limit' : 'sql_error'
    finish({ ok: false, code, error: msg.slice(0, 300) }, 1)
  } finally {
    try { db && db.close() } catch { /* exiting */ }
  }
})
