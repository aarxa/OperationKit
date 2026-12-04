/**
 * Event-log switches (obj 902181). Read at point of use, no restart.
 *
 *   memory_log_enabled   '1' = ingest runs (shadow mode, §13 step 1). No row = OFF.
 */
import type Database from 'better-sqlite3'

export const MEMORY_LOG_ENABLED_SETTING = 'memory_log_enabled'

export function memoryLogEnabled(db: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  const e = (env.CC_MEMORY_LOG_ENABLED ?? '').trim()
  if (e === '0') return false
  if (e === '1') return true
  try {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(MEMORY_LOG_ENABLED_SETTING) as { value: string } | undefined
    return r?.value === '1'
  } catch {
    return false
  }
}
