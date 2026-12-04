#!/usr/bin/env tsx
/**
 * db-backup — consistent copy of the live SQLite database (obj 720210).
 *
 *   tsx server/src/scripts/db-backup.ts <dest.db>
 *
 * Run by install/backup.sh inside the app container while the app is running.
 * Uses SQLite's online backup API (the same thing as `sqlite3 .backup`), so the
 * copy is consistent even mid-write, then opens the copy and runs
 * `PRAGMA integrity_check`. Prints one JSON line; exit 1 unless the copy is ok.
 *
 *   tsx server/src/scripts/db-backup.ts --memory <src memory dir> <dest dir>
 *
 * Same, for every event-log memory file (obj 902180, EVENT-LOG-MEMORY.md §4):
 * `<ws>.db`, `<ws>.restricted.db` and `people/<userId>.db` under the memory
 * folder, each copied with the online backup API and integrity-checked, into the
 * same layout under <dest dir> (folders 0700, files 0600). A missing memory
 * folder is ok (nothing written yet). install/backup.sh tars the result as
 * memory.tar.gz instead of copying the live files mid-write.
 */
import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'

export async function backupDatabase(src: string, dest: string): Promise<{ ok: boolean; bytes: number; integrity: string }> {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.rmSync(dest, { force: true })
  const live = new Database(src, { readonly: true, fileMustExist: true })
  try {
    await live.backup(dest)
  } finally {
    live.close()
  }
  const copy = new Database(dest, { readonly: true, fileMustExist: true })
  let integrity: string
  try {
    const rows = copy.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>
    integrity = rows.map(r => r.integrity_check).join('; ')
  } finally {
    copy.close()
  }
  return { ok: integrity === 'ok', bytes: fs.statSync(dest).size, integrity }
}

export interface MemoryBackupResult {
  ok: boolean
  files: Array<{ file: string; ok: boolean; bytes: number; integrity: string }>
  bytes: number
}

/** The memory files under `dir`: `*.db` at the top and in `people/`. Never -wal / -shm. */
export function listMemoryFiles(dir: string): string[] {
  const out: string[] = []
  for (const sub of ['', 'people']) {
    const d = path.join(dir, sub)
    let names: string[] = []
    try { names = fs.readdirSync(d) } catch { continue }
    for (const n of names.sort()) {
      if (n.endsWith('.db') && fs.statSync(path.join(d, n)).isFile()) out.push(sub ? `${sub}/${n}` : n)
    }
  }
  return out
}

export async function backupMemoryDir(srcDir: string, destDir: string): Promise<MemoryBackupResult> {
  fs.rmSync(destDir, { recursive: true, force: true })
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
  const files: MemoryBackupResult['files'] = []
  for (const rel of listMemoryFiles(srcDir)) {
    const dest = path.join(destDir, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
    try {
      const r = await backupDatabase(path.join(srcDir, rel), dest)
      fs.chmodSync(dest, 0o600)
      files.push({ file: rel, ...r })
    } catch (err) {
      files.push({ file: rel, ok: false, bytes: 0, integrity: (err as Error).message })
    }
  }
  return { ok: files.every(f => f.ok), files, bytes: files.reduce((a, f) => a + f.bytes, 0) }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)
if (isMain && process.argv[2] === '--memory') {
  const [srcDir, destDir] = process.argv.slice(3)
  if (!srcDir || !destDir) {
    console.error('usage: db-backup.ts --memory <src memory dir> <dest dir>')
    process.exit(2)
  }
  try {
    const r = await backupMemoryDir(srcDir, destDir)
    console.log(JSON.stringify(r))
    process.exit(r.ok ? 0 : 1)
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: (err as Error).message }))
    process.exit(1)
  }
} else if (isMain) {
  const dest = process.argv[2]
  const src = process.env.DB_PATH || '/app/data/command-center.db'
  if (!dest) {
    console.error('usage: db-backup.ts <dest.db>')
    process.exit(2)
  }
  try {
    const r = await backupDatabase(src, dest)
    console.log(JSON.stringify(r))
    process.exit(r.ok ? 0 : 1)
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: (err as Error).message }))
    process.exit(1)
  }
}
