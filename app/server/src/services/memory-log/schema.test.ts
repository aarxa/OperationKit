/**
 * Memory-file migrations (obj 902180, EVENT-LOG-MEMORY.md §4).
 *   - an EMPTY file migrates to the current version with every table, FTS
 *     index, trigger and view;
 *   - re-running is a no-op, and a file NEWER than the code is refused;
 *   - the migration also applies cleanly on a copy of the CURRENT production
 *     main-DB schema (no name collides with an existing table), and the store
 *     itself never writes into the main database.
 */
import { describe, it, expect, afterAll } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { APPEND_ONLY_TABLES, MEMORY_SCHEMA_VERSION, applyMemoryPragmas, migrateMemoryDb } from './schema.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-schema-'))
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }))

const PROD_SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '__fixtures__', 'prod-schema-snapshot.sql')

const EXPECTED_TABLES = ['events', 'calls', 'call_segments', 'call_links', 'digests', 'ingest_cursors', 'purges', 'purge_grants', 'entity_refs', 'index_cursors']
const EXPECTED_FTS = ['events_fts', 'call_segments_fts']

function objects(db: Database.Database, type: string): string[] {
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type = ? ORDER BY name`).all(type) as Array<{ name: string }>).map(r => r.name)
}

function fresh(name: string): Database.Database {
  const db = new Database(path.join(TMP, name))
  applyMemoryPragmas(db)
  return db
}

describe('memory-log schema migrations', () => {
  it('migrates an empty file to the current version with every table, FTS index, trigger and view', () => {
    const db = fresh('empty.db')
    expect(db.pragma('user_version', { simple: true })).toBe(0)
    expect(migrateMemoryDb(db)).toEqual({ from: 0, to: MEMORY_SCHEMA_VERSION })
    expect(db.pragma('user_version', { simple: true })).toBe(MEMORY_SCHEMA_VERSION)

    const tables = objects(db, 'table')
    for (const t of [...EXPECTED_TABLES, ...EXPECTED_FTS]) expect(tables).toContain(t)
    const fts = db.prepare(`SELECT name, sql FROM sqlite_master WHERE name IN ('events_fts','call_segments_fts')`).all() as Array<{ sql: string }>
    for (const r of fts) expect(r.sql).toMatch(/USING fts5/i)

    const triggers = objects(db, 'trigger')
    for (const t of APPEND_ONLY_TABLES) {
      expect(triggers).toContain(`${t}_no_update`)
      expect(triggers).toContain(`${t}_no_delete`)
    }
    for (const t of ['events_fts_ai', 'events_fts_ad', 'call_segments_fts_ai', 'call_segments_fts_ad']) expect(triggers).toContain(t)
    expect(objects(db, 'view')).toEqual(expect.arrayContaining(['card_latest', 'entities']))
    expect(objects(db, 'index')).toEqual(expect.arrayContaining(['events_card', 'events_kind', 'events_session', 'events_call', 'events_time']))
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
    db.close()
  })

  it('is idempotent: re-running on a migrated file (and a byte copy of it with rows) changes nothing', () => {
    const src = path.join(TMP, 'populated.db')
    const db = new Database(src)
    applyMemoryPragmas(db)
    migrateMemoryDb(db)
    db.prepare(`INSERT INTO events (uid, occurred_at, kind, actor_type, title) VALUES ('t:1', '2026-12-01T00:00:00.000Z', 'card.created', 'system', 'hello')`).run()
    db.pragma('wal_checkpoint(TRUNCATE)')
    const schemaBefore = db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).all()
    expect(migrateMemoryDb(db)).toEqual({ from: MEMORY_SCHEMA_VERSION, to: MEMORY_SCHEMA_VERSION })
    expect(db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).all()).toEqual(schemaBefore)
    db.close()

    const copyPath = path.join(TMP, 'populated-copy.db')
    fs.copyFileSync(src, copyPath)
    const copy = fresh('populated-copy.db')
    expect(migrateMemoryDb(copy)).toEqual({ from: MEMORY_SCHEMA_VERSION, to: MEMORY_SCHEMA_VERSION })
    expect((copy.prepare(`SELECT count(*) AS n FROM events`).get() as { n: number }).n).toBe(1)
    expect((copy.prepare(`SELECT rowid FROM events_fts WHERE events_fts MATCH 'hello'`).all()).length).toBe(1)
    copy.close()
  })

  it('refuses a file whose schema is newer than this code', () => {
    const db = fresh('future.db')
    db.pragma(`user_version = ${MEMORY_SCHEMA_VERSION + 1}`)
    expect(() => migrateMemoryDb(db)).toThrow(/newer than this code/)
    db.close()
  })

  it('a failed step rolls back: no half-migrated file', () => {
    const db = fresh('half.db')
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY)') // a collision the v1 step will hit
    expect(() => migrateMemoryDb(db)).toThrow()
    expect(db.pragma('user_version', { simple: true })).toBe(0)
    expect(objects(db, 'table')).not.toContain('calls')
    db.close()
  })

  it('applies cleanly on a copy of the current production main-DB schema (no name collisions)', () => {
    const db = fresh('prod-schema-copy.db')
    db.pragma('foreign_keys = OFF') // the snapshot is schema-only, in name order
    db.exec(fs.readFileSync(PROD_SNAPSHOT, 'utf8'))
    db.pragma('foreign_keys = ON')
    const before = objects(db, 'table')
    expect(before.length).toBeGreaterThan(50)
    expect(migrateMemoryDb(db).to).toBe(MEMORY_SCHEMA_VERSION)
    const after = objects(db, 'table')
    for (const t of before) expect(after).toContain(t)
    for (const t of EXPECTED_TABLES) expect(after).toContain(t)
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
    db.close()
  })
})
