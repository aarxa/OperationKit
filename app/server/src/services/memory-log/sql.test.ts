/**
 * memory_sql (obj 902183, EVENT-LOG-MEMORY.md §8 "Read-only SQL"): the hostile
 * SQL list from the design, plus the row cap, byte cap, timeout and the
 * workspace wall, run through the real child-process runner.
 *
 * Every refusal is asserted BEFORE execution (the code names the layer that
 * caught it); every allowed query is asserted to return only this workspace's rows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { closeMemoryStore, appendEvents, memoryFilePath } from './store.js'
import { MEMORY_SQL_LIMITS, MemorySqlError, runMemorySql } from './sql.js'
import { checkMemorySqlPlan, checkMemorySqlText, tokenizeSql } from './sql-guard.js'
import { CROSS_MARKER, WS_A, WS_B, seedMemoryFixture, type MemoryFixture } from '../../__fixtures__/memory-log-fixture.js'

let TMP = ''
const prevDir = process.env.CC_MEMORY_DIR
let fx: MemoryFixture

beforeAll(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-sql-'))
  process.env.CC_MEMORY_DIR = TMP
  fx = seedMemoryFixture()
  // 40 more alpha events so the row cap has something to cut.
  appendEvents(WS_A, Array.from({ length: 40 }, (_, i) => ({
    uid: `bulk:${i}`, occurred_at: `2026-12-03T00:00:${String(i).padStart(2, '0')}Z`, kind: 'activity.progress' as const,
    actor_type: 'worker' as const, card_id: 101, title: `bulk ${i}`, body: 'x'.repeat(200),
  })))
})
afterAll(() => {
  closeMemoryStore()
  if (prevDir === undefined) delete process.env.CC_MEMORY_DIR
  else process.env.CC_MEMORY_DIR = prevDir
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function refused(sql: string, extra: Record<string, unknown> = {}): Promise<MemorySqlError> {
  try {
    await runMemorySql({ workspace: WS_A, sql, ...extra })
  } catch (err) {
    expect(err).toBeInstanceOf(MemorySqlError)
    return err as MemorySqlError
  }
  throw new Error(`expected a refusal for: ${sql}`)
}

describe('allowed reads', () => {
  it('a SELECT returns this workspace rows, with column names', async () => {
    const r = await runMemorySql({ workspace: WS_A, sql: 'SELECT id, kind, card_id FROM events WHERE card_id = ? ORDER BY id LIMIT 2', params: [101] })
    expect(r.columns).toEqual(['id', 'kind', 'card_id'])
    expect(r.rows).toEqual([[fx.a101Status, 'card.status', 101], [fx.a101End, 'session.end', 101]])
    expect(r.truncated).toBe(false)
  })

  it('WITH, joins, FTS MATCH, json_extract, views and sqlite_master reads are allowed', async () => {
    const fts = await runMemorySql({ workspace: WS_A, sql: `WITH hits AS (SELECT rowid FROM events_fts WHERE events_fts MATCH 'neon') SELECT e.card_id FROM hits JOIN events e ON e.id = hits.rowid WHERE e.kind = 'card.status'` })
    expect(fts.rows).toEqual([[101]])
    const meta = await runMemorySql({ workspace: WS_A, sql: `SELECT json_extract(meta, '$.to') FROM events WHERE id = ${fx.a101Status}` })
    expect(meta.rows).toEqual([['review']])
    const view = await runMemorySql({ workspace: WS_A, sql: 'SELECT card_id, status FROM card_latest WHERE card_id = 101' })
    expect(view.rows).toEqual([[101, 'review']])
    const master = await runMemorySql({ workspace: WS_A, sql: `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'` })
    expect(master.rows).toEqual([['events']])
    const seg = await runMemorySql({ workspace: WS_A, sql: `SELECT c.company_key, s.speaker FROM call_segments s JOIN calls c ON c.id = s.call_id WHERE s.text LIKE '%pricing%'` })
    expect(seg.rows).toEqual([['acme.com', 'Dana']])
  })

  it('a trailing semicolon and comments are fine', async () => {
    const r = await runMemorySql({ workspace: WS_A, sql: '-- count\n/* all kinds */ SELECT COUNT(*) FROM events;' })
    expect(r.rows[0][0]).toBeGreaterThan(40)
  })
})

describe('the workspace wall', () => {
  it("another workspace's rows are not in the file the query runs on", async () => {
    const r = await runMemorySql({ workspace: WS_A, sql: `SELECT COUNT(*) FROM events WHERE body LIKE '%${CROSS_MARKER}%' OR card_id = 201` })
    expect(r.rows).toEqual([[0]])
    const b = await runMemorySql({ workspace: WS_B, sql: 'SELECT card_id FROM events' })
    expect(b.rows).toEqual([[201]])
  })

  it('a restricted call is not reachable: its segments live in another file', async () => {
    const r = await runMemorySql({ workspace: WS_A, sql: `SELECT COUNT(*) FROM call_segments WHERE text LIKE '%merger%'` })
    expect(r.rows).toEqual([[0]])
    const restrictedIds = await runMemorySql({ workspace: WS_A, sql: `SELECT id FROM calls WHERE visibility = 'restricted'` })
    expect(restrictedIds.rows).toEqual([])
    expect(fx.callRestricted).toBeGreaterThan(0)
  })

  it('ATTACH of another workspace file is refused in every spelling', async () => {
    const other = memoryFilePath(WS_B)
    for (const sql of [
      `ATTACH '${other}' AS b`,
      `attach database '${other}' as b`,
      `AtTaCh '${other}' AS b`,
      `/* read */ ATTACH '${other}' AS b`,
      `-- x\nATTACH '${other}' AS b`,
      `WITH x AS (SELECT 1) ATTACH '${other}' AS b`,
      `SELECT 1; ATTACH '${other}' AS b`,
      `SELECT * FROM events; ATTACH '${other}' AS b; SELECT * FROM b.events`,
      `DETACH b`,
    ]) {
      const e = await refused(sql)
      expect(['not_select', 'forbidden_keyword', 'multiple_statements'], sql).toContain(e.code)
    }
  })

  it('a schema-qualified read of another database name fails (nothing is attached)', async () => {
    const e = await refused('SELECT * FROM b.events')
    expect(e.code).toBe('sql_error')
  })
})

describe('hostile SQL is refused before it runs', () => {
  const cases: Array<[string, string]> = [
    ['PRAGMA user_version', 'not_select'],
    ['PRAGMA writable_schema = ON', 'not_select'],
    ['SELECT 1; PRAGMA query_only = OFF', 'multiple_statements'],
    ['SELECT * FROM pragma_table_info(\'events\')', 'forbidden_table'],
    ['SELECT * FROM pragma_database_list', 'forbidden_table'],
    ['SELECT 1; SELECT 2', 'multiple_statements'],
    ["SELECT load_extension('/tmp/evil.so')", 'forbidden_function'],
    [`SELECT "load_extension"('/tmp/evil.so')`, 'forbidden_function'],
    ['SELECT LOAD_EXTENSION(\'x\')', 'forbidden_function'],
    ['SELECT randomblob(1e9)', 'forbidden_function'],
    ['SELECT length(zeroblob(1000000000))', 'forbidden_function'],
    ['SELECT readfile(\'/etc/passwd\')', 'forbidden_function'],
    ['INSERT INTO events (uid) VALUES (\'x\')', 'not_select'],
    ['WITH x AS (SELECT 1) INSERT INTO events (uid) SELECT 1 FROM x', 'forbidden_keyword'],
    ['WITH x AS (SELECT 1) DELETE FROM events', 'forbidden_keyword'],
    ['WITH x AS (SELECT 1) UPDATE events SET title = 1', 'forbidden_keyword'],
    ['REPLACE INTO events (uid) VALUES (1)', 'not_select'],
    ['SELECT 1 UNION SELECT 2 FROM events RETURNING id', 'forbidden_keyword'],
    ['DROP TABLE events', 'not_select'],
    ['VACUUM INTO \'/tmp/copy.db\'', 'not_select'],
    ['SELECT target FROM purge_grants', 'forbidden_table'],
    ['SELECT * FROM "purges"', 'forbidden_table'],
    ['SELECT * FROM [ingest_cursors]', 'forbidden_table'],
    ['SELECT * FROM events_fts_data', 'forbidden_table'],
    ['SELECT * FROM sqlite_dbpage', 'forbidden_table'],
    ['SELECT * FROM dbstat', 'forbidden_table'],
    ['   ', 'empty'],
    ['-- only a comment', 'empty'],
    ['(SELECT 1)', 'not_select'],
    ['VALUES (1)', 'not_select'],
  ]
  for (const [sql, code] of cases) {
    it(`${code}: ${sql.slice(0, 60)}`, async () => {
      expect((await refused(sql)).code).toBe(code)
    })
  }

  it('a keyword inside a string or comment is text, not a statement', async () => {
    const r = await runMemorySql({ workspace: WS_A, sql: `SELECT 'attach; pragma; insert' AS t /* drop table */` })
    expect(r.rows).toEqual([['attach; pragma; insert']])
    expect(checkMemorySqlText(`SELECT replace(title, 'a', 'b') FROM events`).ok).toBe(true)
  })

  it('too long is refused', async () => {
    expect((await refused(`SELECT 1 ${' '.repeat(9000)}`)).code).toBe('too_long')
  })

  it('bad params are refused', async () => {
    expect((await refused('SELECT ?', { params: [{ a: 1 }] })).code).toBe('bad_params')
    expect((await refused('SELECT ?', { params: 'x' })).code).toBe('bad_params')
  })

  it('the plan layer catches a table the text check cannot name (by root page)', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY); CREATE TABLE secret_rows (v TEXT); INSERT INTO secret_rows VALUES ('s')`)
    const r = checkMemorySqlPlan(db, 'SELECT * FROM secret_rows')
    expect(r).toMatchObject({ ok: false, code: 'forbidden_table' })
    expect(checkMemorySqlPlan(db, 'SELECT id FROM events')).toMatchObject({ ok: true })
    db.close()
  })

  it('the tokenizer reads quoted identifiers and skips strings and comments', () => {
    expect(tokenizeSql(`SELECT "a""b", [c d], \`e\` FROM t -- attach\n/* pragma */ WHERE x = 'pragma'`).map(t => t.value))
      .toEqual(['select', 'a"b', 'c d', 'e', 'from', 't', 'where', 'x'])
  })
})

describe('limits', () => {
  it('the defaults are 500 rows, 256 KB and 3 seconds', () => {
    expect(MEMORY_SQL_LIMITS).toMatchObject({ maxRows: 500, maxBytes: 256 * 1024, timeoutMs: 3_000 })
  })

  it('caps rows at 500 by default and reports it', async () => {
    const r = await runMemorySql({ workspace: WS_A, sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 2000) SELECT x FROM c' })
    expect(r.row_count).toBe(500)
    expect(r.rows).toHaveLength(500)
    expect(r).toMatchObject({ truncated: true, truncated_by: 'rows' })
  })

  it('a caller limit can lower the row cap but never raise it', async () => {
    const low = await runMemorySql({ workspace: WS_A, sql: 'SELECT id FROM events', maxRows: 5 })
    expect(low.rows).toHaveLength(5)
    expect(low.truncated_by).toBe('rows')
    const high = await runMemorySql({ workspace: WS_A, sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 2000) SELECT x FROM c', maxRows: 100_000 })
    expect(high.rows).toHaveLength(500)
  })

  it('caps the bytes returned', async () => {
    const r = await runMemorySql({ workspace: WS_A, sql: `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 400) SELECT printf('%.2000c', 'y') FROM c` })
    expect(r.truncated_by).toBe('bytes')
    expect(JSON.stringify(r.rows).length).toBeLessThanOrEqual(MEMORY_SQL_LIMITS.maxBytes + 4)
    expect(r.row_count).toBeLessThan(400)
  })

  it('a query that never ends is killed at the wall clock', async () => {
    const started = Date.now()
    const e = await refused('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c', { timeoutMs: 400 })
    expect(e.code).toBe('timeout')
    expect(e.status).toBe(408)
    expect(Date.now() - started).toBeLessThan(2_500)
  })

  it('a query that tries to use a huge amount of memory fails inside the child, not the server', async () => {
    const e = await refused(`SELECT length(printf('%.*c', 200000000, 'x'))`)
    expect(['memory_limit', 'sql_error']).toContain(e.code)
  })

  it('a workspace with no memory file returns no rows (and still checks the SQL)', async () => {
    const r = await runMemorySql({ workspace: 'gamma', sql: 'SELECT * FROM events' })
    expect(r.rows).toEqual([])
    await expect(runMemorySql({ workspace: 'gamma', sql: 'PRAGMA user_version' })).rejects.toMatchObject({ code: 'not_select' })
  })
})
