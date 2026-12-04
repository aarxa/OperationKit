/**
 * Guard: appendEvents / appendCall are the ONLY writers of the memory log
 * (obj 902180, EVENT-LOG-MEMORY.md §4 + §5).
 *
 * Read from source (comments stripped), every non-test file under app/server/src,
 * app/shared and the repo's scripts/:
 *   1. Only services/memory-log/store.ts may INSERT into a log table
 *      (events, calls, call_segments, call_links). Anything else would skip the
 *      write-time redaction and the kind / file checks.
 *   2. Only services/memory-log/schema.ts may write an FTS table (its triggers).
 *   3. NO file — store.ts included — may REPLACE, UPSERT (`DO UPDATE`), UPDATE or
 *      DELETE FROM a log table. The database refuses these anyway (append-only
 *      triggers + recursive_triggers); this catches the attempt in review.
 *      The purge path (card 902185) is the one future exception: it goes in
 *      DELETE_ALLOWED with its reason.
 *
 *   4. The DERIVED index tables (entity_refs, digests, index_cursors; obj 902186)
 *      are written only by services/memory-log/index-layer.ts, and only it may
 *      take the index write handle (`withIndexWriter`). The index is rebuilt
 *      from the log; nothing else may put rows in it.
 *
 * Modelled on services/kb-semantic/kb-write-hook.guard.test.ts.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'

const SERVER_SRC = path.resolve(import.meta.dirname, '..', '..')
const ROOTS = [SERVER_SRC, path.resolve(SERVER_SRC, '..', '..', 'shared'), path.resolve(SERVER_SRC, '..', '..', '..', 'scripts')]

const LOG_TABLES = '(?:events|calls|call_segments|call_links)'
const FTS_TABLES = '(?:events_fts|call_segments_fts)'
const Q = '["`\\[]?' // optional identifier quote

const INSERT_RE = new RegExp(`\\bINSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${Q}${LOG_TABLES}${Q}(?![\\w])`, 'i')
const FTS_WRITE_RE = new RegExp(`\\bINSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${Q}${FTS_TABLES}${Q}(?![\\w])`, 'i')
const FORBIDDEN_RES: Array<[string, RegExp]> = [
  ['REPLACE INTO', new RegExp(`\\bREPLACE\\s+INTO\\s+${Q}${LOG_TABLES}${Q}(?![\\w])`, 'i')],
  ['INSERT OR REPLACE', new RegExp(`\\bINSERT\\s+OR\\s+REPLACE\\s+INTO\\s+${Q}${LOG_TABLES}${Q}(?![\\w])`, 'i')],
  ['UPDATE', new RegExp(`\\bUPDATE\\s+(?:OR\\s+\\w+\\s+)?${Q}${LOG_TABLES}${Q}\\s+SET\\b`, 'i')],
  ['DELETE FROM', new RegExp(`\\bDELETE\\s+FROM\\s+${Q}${LOG_TABLES}${Q}(?![\\w])`, 'i')],
]
/** An UPSERT that updates: any `DO UPDATE` in a file that inserts into a log table. */
const DO_UPDATE_RE = /\bDO\s+UPDATE\b/i

const INDEX_TABLES = '(?:entity_refs|digests|index_cursors)'
const INDEX_WRITE_RE = new RegExp(
  `\\b(?:(?:INSERT|REPLACE)\\s+(?:OR\\s+\\w+\\s+)?INTO|UPDATE(?:\\s+OR\\s+\\w+)?|DELETE\\s+FROM)\\s+${Q}${INDEX_TABLES}${Q}(?![\\w])`, 'i')
const INDEX_WRITE_ALLOWED = ['services/memory-log/index-layer.ts']
const INDEX_HANDLE_ALLOWED = ['services/memory-log/store.ts', 'services/memory-log/index-layer.ts']

const INSERT_ALLOWED = ['services/memory-log/store.ts']
const FTS_WRITE_ALLOWED = ['services/memory-log/schema.ts']
/** Files allowed to DELETE FROM a log table (recorded purges only). Empty until card 902185. */
const DELETE_ALLOWED: string[] = []

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
    .replace(/^\s*--.*$/gm, '')
}

function sourceFiles(): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = []
  const walk = (dir: string) => {
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(c|m)?[jt]s$/.test(e.name) && !/\.(test|spec)\.[cm]?[jt]s$/.test(e.name)) {
        out.push({ rel: path.relative(SERVER_SRC, p).split(path.sep).join('/'), text: stripComments(fs.readFileSync(p, 'utf8')) })
      }
    }
  }
  for (const r of ROOTS) walk(r)
  return out
}

describe('memory-log writer guard', () => {
  const files = sourceFiles()

  it('scans a real tree (not vacuous)', () => {
    expect(files.length).toBeGreaterThan(500)
    expect(files.map(f => f.rel)).toEqual(expect.arrayContaining([...INSERT_ALLOWED, ...FTS_WRITE_ALLOWED]))
  })

  it('the patterns catch the shapes they are meant to catch', () => {
    expect(INSERT_RE.test('INSERT INTO events (uid) VALUES (?)')).toBe(true)
    expect(INSERT_RE.test('insert or ignore into "call_segments" (x)')).toBe(true)
    expect(INSERT_RE.test('INSERT INTO events_fts(rowid) VALUES (1)')).toBe(false)
    expect(INSERT_RE.test('INSERT INTO objective_events (x)')).toBe(false)
    expect(FTS_WRITE_RE.test('INSERT INTO events_fts(events_fts) VALUES (\'optimize\')')).toBe(true)
    const hit = (s: string) => FORBIDDEN_RES.some(([, re]) => re.test(s))
    expect(hit('REPLACE INTO events (uid) VALUES (1)')).toBe(true)
    expect(hit('INSERT OR REPLACE INTO calls (uid) VALUES (1)')).toBe(true)
    expect(hit('UPDATE events SET body = ?')).toBe(true)
    expect(hit('UPDATE OR IGNORE call_links SET x = 1')).toBe(true)
    expect(hit('DELETE FROM call_segments WHERE id = 1')).toBe(true)
    expect(hit('CREATE TRIGGER x BEFORE UPDATE ON events')).toBe(false)
    expect(hit('UPDATE objective_events SET x = 1')).toBe(false)
    expect(hit('DELETE FROM bot_card_wakes WHERE id = 1')).toBe(false)
    expect(INDEX_WRITE_RE.test('INSERT INTO entity_refs (entity_kind) VALUES (?)')).toBe(true)
    expect(INDEX_WRITE_RE.test('UPDATE digests SET superseded_by = ?')).toBe(true)
    expect(INDEX_WRITE_RE.test('DELETE FROM index_cursors')).toBe(true)
    expect(INDEX_WRITE_RE.test('SELECT * FROM entity_refs')).toBe(false)
    expect(INDEX_WRITE_RE.test('CREATE TABLE digests (id INTEGER)')).toBe(false)
  })

  it('only index-layer.ts writes the derived index tables or takes the index write handle', () => {
    expect(files.map(f => f.rel)).toEqual(expect.arrayContaining(INDEX_WRITE_ALLOWED))
    const writers = files.filter(f => INDEX_WRITE_RE.test(f.text) && !INDEX_WRITE_ALLOWED.includes(f.rel)).map(f => f.rel)
    expect(writers, 'the index is derived: write it through index-layer.ts (refreshIndex / rebuildIndex)').toEqual([])
    const handles = files.filter(f => /\bwithIndexWriter\b/.test(f.text) && !INDEX_HANDLE_ALLOWED.includes(f.rel)).map(f => f.rel)
    expect(handles).toEqual([])
  })

  it('only store.ts inserts into the log tables', () => {
    const offenders = files.filter(f => INSERT_RE.test(f.text) && !INSERT_ALLOWED.includes(f.rel)).map(f => f.rel)
    expect(offenders, 'write through appendEvents / appendCall (services/memory-log/store.ts) instead').toEqual([])
  })

  it('only schema.ts writes the FTS tables', () => {
    const offenders = files.filter(f => FTS_WRITE_RE.test(f.text) && !FTS_WRITE_ALLOWED.includes(f.rel)).map(f => f.rel)
    expect(offenders).toEqual([])
  })

  it('no file replaces, upserts-with-update, updates or deletes log rows', () => {
    const offenders: string[] = []
    for (const f of files) {
      for (const [label, re] of FORBIDDEN_RES) {
        if (label === 'DELETE FROM' && DELETE_ALLOWED.includes(f.rel)) continue
        if (re.test(f.text)) offenders.push(`${f.rel}: ${label}`)
      }
      if (INSERT_RE.test(f.text) && DO_UPDATE_RE.test(f.text)) offenders.push(`${f.rel}: ON CONFLICT … DO UPDATE`)
    }
    expect(offenders, 'the event log is append-only: a correction is a new row with `supersedes`').toEqual([])
  })
})
