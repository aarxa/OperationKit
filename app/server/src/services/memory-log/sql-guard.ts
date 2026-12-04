/**
 * The read-only SQL wall for `memory_sql` (obj 902183, docs/design/EVENT-LOG-MEMORY.md §8 "Read-only SQL").
 *
 * The SQL tool is the one most likely to break the workspace wall, so it has
 * layers. This file holds the two checks that run BEFORE any row is read:
 *
 *   1. `checkMemorySqlText` — static, on the text: one statement that starts
 *      with SELECT or WITH, no ATTACH / DETACH / PRAGMA / write keyword, no
 *      denied function (load_extension, randomblob, …), no `pragma_*` or
 *      page-level virtual table. Comments and string literals are skipped, so
 *      `/* x *\/ attach` and `'attach'` are read for what they are.
 *   2. `checkMemorySqlPlan` — on a prepared statement against the real file:
 *      better-sqlite3 must say it is a reader and read-only, every schema object
 *      the text names must be on MEMORY_SQL_OBJECTS, and the EXPLAIN program may
 *      only open b-trees of allowed tables (by root page, so a quoted or
 *      oddly-cased name cannot slip past) in the main database, and may only call
 *      functions that are not denied (by the opcode's own function name).
 *
 * The other layers live elsewhere: the FILE is the workspace wall (the query
 * runs on `memory/<ws>.db` only, opened read-only, chosen by the server from the
 * caller — sql.ts), and the query executes in a short-lived child process with a
 * wall clock, an address-space limit and row/byte caps (memory-sql-runner.mjs).
 *
 * There is no "workspace = ?" predicate to forget: a memory file holds ONE
 * workspace's rows and nothing else (store.ts), and ATTACH — the only way to
 * reach a second file from SQL — is refused here twice (keyword, and
 * `stmt.reader === false`).
 */
import type Database from 'better-sqlite3'

/** Longest SQL text accepted. A real question fits in far less. */
export const MEMORY_SQL_MAX_CHARS = 8_000

/**
 * Schema objects a query may name. Everything else in the file (purge_grants,
 * purges, ingest_cursors, the FTS shadow tables) is refused.
 */
export const MEMORY_SQL_OBJECTS: readonly string[] = [
  'events', 'events_fts', 'calls', 'call_segments', 'call_segments_fts', 'call_links', 'digests', 'card_latest',
  // The derived entity index (obj 902186): pointers back to events, rebuilt from them.
  'entity_refs', 'entities',
  'sqlite_schema', 'sqlite_master',
]

/** Tables whose b-trees (and indexes) the EXPLAIN program may open. Views expand to these. */
const PLAN_TABLES = new Set(['events', 'calls', 'call_segments', 'call_links', 'digests', 'entity_refs', 'sqlite_schema', 'sqlite_master'])

/** Keywords that never belong in a read. `replace` only as a statement (`replace(...)` is a string function). */
const FORBIDDEN_KEYWORDS = new Set([
  'attach', 'detach', 'pragma', 'vacuum', 'insert', 'update', 'delete', 'create', 'drop', 'alter', 'reindex',
  'analyze', 'begin', 'commit', 'rollback', 'savepoint', 'release', 'returning',
])

/**
 * Functions refused anywhere in the query. load_extension and the file
 * functions reach outside the database; randomblob / zeroblob are the cheap way
 * to exhaust memory; fts3_tokenizer can register a tokenizer pointer.
 */
export const MEMORY_SQL_DENIED_FUNCTIONS: readonly string[] = [
  'load_extension', 'randomblob', 'zeroblob', 'readfile', 'writefile', 'edit', 'fts3_tokenizer',
  'sqlite_compileoption_get', 'sqlite_compileoption_used',
]
const DENIED_FUNCTIONS = new Set(MEMORY_SQL_DENIED_FUNCTIONS)

/** Eponymous / page-level virtual tables that expose the file itself, not its rows. */
const DENIED_IDENT = new Set(['sqlite_dbpage', 'dbstat', 'sqlite_stmt', 'sqlite_temp_master', 'sqlite_temp_schema', 'fts5vocab'])

export type MemorySqlRefusal =
  | 'empty'
  | 'too_long'
  | 'not_select'
  | 'multiple_statements'
  | 'forbidden_keyword'
  | 'forbidden_function'
  | 'forbidden_table'
  | 'not_read_only'
  | 'sql_error'

export type MemorySqlCheck = { ok: true } | { ok: false; code: MemorySqlRefusal; reason: string }

interface Token {
  kind: 'word' | 'quoted' | 'punct'
  /** Lower-cased word / identifier, or the punctuation character. */
  value: string
}

/**
 * Split SQL into words, quoted identifiers and the punctuation the checks need
 * (`(`, `)`, `;`, `.`). Comments, string literals and numbers are dropped. An
 * unterminated comment or literal swallows the rest (SQLite would refuse it).
 */
export function tokenizeSql(sql: string): Token[] {
  const out: Token[] = []
  let i = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (c === "'") {
      i++
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue }
          break
        }
        i++
      }
      i++
      continue
    }
    if (c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c
      let j = i + 1
      let v = ''
      while (j < n) {
        if (sql[j] === close) {
          if (close !== ']' && sql[j + 1] === close) { v += close; j += 2; continue }
          break
        }
        v += sql[j]
        j++
      }
      out.push({ kind: 'quoted', value: v.toLowerCase() })
      i = j + 1
      continue
    }
    if (/[A-Za-z_]/.test(c) || c.charCodeAt(0) > 127) {
      let j = i + 1
      while (j < n && (/[A-Za-z0-9_$]/.test(sql[j]) || sql.charCodeAt(j) > 127)) j++
      out.push({ kind: 'word', value: sql.slice(i, j).toLowerCase() })
      i = j
      continue
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1
      while (j < n && /[0-9A-Za-z_.]/.test(sql[j])) j++
      i = j
      continue
    }
    if (c === '(' || c === ')' || c === ';' || c === '.') out.push({ kind: 'punct', value: c })
    i++
  }
  return out
}

function refuse(code: MemorySqlRefusal, reason: string): MemorySqlCheck {
  return { ok: false, code, reason }
}

/** Identifiers (words + quoted) the text names, for the schema-object check. */
function identifiers(tokens: Token[]): Set<string> {
  const s = new Set<string>()
  for (const t of tokens) if (t.kind !== 'punct') s.add(t.value)
  return s
}

/** Layer 1: the text alone. */
export function checkMemorySqlText(sql: unknown): MemorySqlCheck {
  if (typeof sql !== 'string' || !sql.trim()) return refuse('empty', 'sql is required')
  if (sql.length > MEMORY_SQL_MAX_CHARS) return refuse('too_long', `sql is longer than ${MEMORY_SQL_MAX_CHARS} characters`)
  if (sql.includes('\0')) return refuse('sql_error', 'sql contains a NUL character')
  const tokens = tokenizeSql(sql)
  if (tokens.length === 0) return refuse('empty', 'sql has no statement (only comments?)')
  const first = tokens[0]
  if (first.kind !== 'word' || (first.value !== 'select' && first.value !== 'with')) {
    return refuse('not_select', 'Only one read query is allowed: it must start with SELECT or WITH')
  }
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]
    if (t.kind === 'punct' && t.value === ';') {
      if (tokens.slice(k + 1).length > 0) return refuse('multiple_statements', 'Only one statement is allowed')
      continue
    }
    if (t.kind === 'punct') continue
    const next = tokens[k + 1]
    const isCall = next?.kind === 'punct' && next.value === '('
    if (isCall && DENIED_FUNCTIONS.has(t.value)) {
      return refuse('forbidden_function', `The function ${t.value}() is not allowed`)
    }
    if (t.kind === 'word') {
      if (FORBIDDEN_KEYWORDS.has(t.value)) return refuse('forbidden_keyword', `${t.value.toUpperCase()} is not allowed: the memory log is read-only`)
      if (t.value === 'replace' && !isCall) return refuse('forbidden_keyword', 'REPLACE is not allowed: the memory log is read-only')
    }
    if (t.value.startsWith('pragma_') || DENIED_IDENT.has(t.value)) {
      return refuse('forbidden_table', `${t.value} is not allowed: query the memory tables only`)
    }
  }
  return { ok: true }
}

interface SchemaObject { name: string; type: string; tbl_name: string; rootpage: number | null }

const OPEN_OPS = new Set(['OpenRead', 'OpenWrite', 'ReopenIdx', 'OpenDup'])
const FUNC_OPS = new Set(['Function', 'PureFunc', 'Function0', 'PureFunc0', 'AggStep', 'AggStep1', 'AggValue', 'AggInverse', 'AggFinal'])

/**
 * Layer 2: the statement as SQLite compiled it, on a READ-ONLY handle to the
 * memory file. Returns the prepared statement only when every check passed.
 * Never executes the query (EXPLAIN and prepare compile only).
 */
export function checkMemorySqlPlan(
  db: Database.Database,
  sql: string,
  params?: unknown[] | Record<string, unknown>,
): { ok: true; stmt: Database.Statement } | { ok: false; code: MemorySqlRefusal; reason: string } {
  const text = checkMemorySqlText(sql)
  if (!text.ok) return text
  let stmt: Database.Statement
  try {
    stmt = db.prepare(sql)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/more than one statement/i.test(msg)) return { ok: false, code: 'multiple_statements', reason: 'Only one statement is allowed' }
    return { ok: false, code: 'sql_error', reason: msg.slice(0, 300) }
  }
  if (!stmt.reader || !stmt.readonly) {
    return { ok: false, code: 'not_read_only', reason: 'Only a read-only query that returns rows is allowed' }
  }

  const objects = db.prepare(`SELECT name, type, tbl_name, rootpage FROM sqlite_schema`).all() as SchemaObject[]
  const allowedNames = new Set(MEMORY_SQL_OBJECTS)
  const named = identifiers(tokenizeSql(sql))
  for (const o of objects) {
    const name = o.name.toLowerCase()
    if (!named.has(name)) continue
    const owner = o.type === 'index' || o.type === 'trigger' ? o.tbl_name.toLowerCase() : name
    if (!allowedNames.has(name) && !allowedNames.has(owner)) {
      return { ok: false, code: 'forbidden_table', reason: `${o.name} is not one of the tables memory_sql may read` }
    }
  }

  const rootOwner = new Map<number, string>([[1, 'sqlite_schema']])
  for (const o of objects) if (o.rootpage) rootOwner.set(o.rootpage, o.tbl_name.toLowerCase())
  let plan: Array<{ opcode: string; p2: number; p3: number; p4: unknown }>
  try {
    const explain = db.prepare(`EXPLAIN ${sql}`)
    plan = (Array.isArray(params) ? explain.all(...params) : params ? explain.all(params) : explain.all()) as typeof plan
  } catch (err) {
    return { ok: false, code: 'sql_error', reason: (err instanceof Error ? err.message : String(err)).slice(0, 300) }
  }
  for (const op of plan) {
    if (OPEN_OPS.has(op.opcode)) {
      if (op.opcode === 'OpenWrite') return { ok: false, code: 'not_read_only', reason: 'The query would write' }
      if (op.p3 !== 0) return { ok: false, code: 'forbidden_table', reason: 'Only the memory file itself may be read (no other database)' }
      if (op.opcode === 'OpenDup') continue
      const owner = rootOwner.get(op.p2)
      if (!owner || !PLAN_TABLES.has(owner)) {
        return { ok: false, code: 'forbidden_table', reason: `The query reads ${owner ?? 'an unknown table'}, which memory_sql may not read` }
      }
    }
    if (FUNC_OPS.has(op.opcode) && typeof op.p4 === 'string') {
      const fn = op.p4.replace(/\(.*$/, '').toLowerCase()
      if (DENIED_FUNCTIONS.has(fn)) return { ok: false, code: 'forbidden_function', reason: `The function ${fn}() is not allowed` }
    }
  }
  return { ok: true, stmt }
}
