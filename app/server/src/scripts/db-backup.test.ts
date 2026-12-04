import { describe, it, expect, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { backupDatabase, backupMemoryDir, listMemoryFiles } from './db-backup.js'
import { appendEvents, closeMemoryStore } from '../services/memory-log/store.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-db-backup-'))
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }))

describe('db-backup (obj 720210)', () => {
  it('copies a live WAL database consistently and integrity-checks the copy', async () => {
    const src = path.join(TMP, 'live.db')
    const live = new Database(src)
    live.pragma('journal_mode = WAL')
    live.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    const ins = live.prepare('INSERT INTO t (v) VALUES (?)')
    for (let i = 0; i < 500; i++) ins.run(`row ${i}`)
    // The writer stays open (as the app does): rows still in the WAL must be in the copy.
    const dest = path.join(TMP, 'out', 'copy.db')
    const r = await backupDatabase(src, dest)
    expect(r).toMatchObject({ ok: true, integrity: 'ok' })
    expect(r.bytes).toBeGreaterThan(0)
    const copy = new Database(dest, { readonly: true })
    expect((copy.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBe(500)
    copy.close()
    live.close()
  })

  it('fails when the source does not exist', async () => {
    await expect(backupDatabase(path.join(TMP, 'missing.db'), path.join(TMP, 'x.db'))).rejects.toThrow()
  })

  it('backs up every memory file (workspace, restricted, person) consistently, mid-write (obj 902180)', async () => {
    const mem = path.join(TMP, 'memory')
    const prev = process.env.CC_MEMORY_DIR
    process.env.CC_MEMORY_DIR = mem
    try {
      const e = (uid: string, kind: 'card.status' | 'chat.user' = 'card.status') =>
        ({ uid, occurred_at: '2026-12-01T00:00:00Z', kind, actor_type: 'system' as const, body: `row ${uid}` })
      appendEvents('alpha', Array.from({ length: 50 }, (_, i) => e(`a:${i}`)))
      appendEvents({ kind: 'restricted', workspace: 'alpha' }, [e('r:1')])
      appendEvents({ kind: 'person', userId: 7 }, [e('p:1', 'chat.user')])
      fs.writeFileSync(path.join(mem, 'notes.txt'), 'not a database')
      expect(listMemoryFiles(mem)).toEqual(['alpha.db', 'alpha.restricted.db', 'people/7.db'])

      // The writers stay open (rows still in the WAL), as in the running app.
      const out = path.join(TMP, 'mem-out')
      const r = await backupMemoryDir(mem, out)
      expect(r.ok).toBe(true)
      expect(r.files.map(f => [f.file, f.integrity])).toEqual([['alpha.db', 'ok'], ['alpha.restricted.db', 'ok'], ['people/7.db', 'ok']])
      const n = (f: string) => {
        const db = new Database(path.join(out, f), { readonly: true })
        try { return (db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n } finally { db.close() }
      }
      expect([n('alpha.db'), n('alpha.restricted.db'), n('people/7.db')]).toEqual([50, 1, 1])
      expect(fs.statSync(path.join(out, 'people', '7.db')).mode & 0o777).toBe(0o600)
      expect(fs.existsSync(path.join(out, 'notes.txt'))).toBe(false)
    } finally {
      closeMemoryStore()
      if (prev === undefined) delete process.env.CC_MEMORY_DIR
      else process.env.CC_MEMORY_DIR = prev
    }
  })

  it('a missing memory folder is an ok, empty backup', async () => {
    const r = await backupMemoryDir(path.join(TMP, 'no-memory-here'), path.join(TMP, 'mem-empty'))
    expect(r).toEqual({ ok: true, files: [], bytes: 0 })
  })
})
