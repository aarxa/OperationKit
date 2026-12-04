/**
 * Record an admin setting change (obj 902181, EVENT-LOG-MEMORY.md §4 "Settings").
 *
 * The admin settings routes that have no audit table of their own call this
 * right after their write. It appends ONE `setting_changes` row (main DB) —
 * who, when, old → new, which route, why — that the event-log ingester turns
 * into a `setting.changed` event. It never throws: a failure to record must not
 * undo or fail the setting change the person asked for (logged instead).
 *
 * Values of a credential-looking key are never stored (`[withheld]`), and every
 * stored value passes the storage scrubber.
 */
import type Database from 'better-sqlite3'
import { redactForStorage } from '../services/secret-redaction.js'
import { isSecretFieldName } from '../services/memory-log/redact.js'

export interface SettingChange {
  key: string
  oldValue: string | null | undefined
  newValue: string | null | undefined
  /** The workspace the setting applies to; omit for an install-wide setting. */
  workspace?: string | null
  /** `user:<id>`, `bot:<slug>`, … */
  actor: string
  actorUserId?: number | null
  /** The route or tool that made the change, e.g. `PATCH /api/internal/routines/settings`. */
  via: string
  reason?: string | null
}

const VALUE_MAX = 500

export function isWithheldSettingKey(key: string): boolean {
  return isSecretFieldName(key) || /(?:^|[_:.-])(?:key|token|secret|password|credential)s?(?:$|[_:.-])/i.test(key)
}

function cleanValue(key: string, v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null
  if (isWithheldSettingKey(key)) return '[withheld]'
  return redactForStorage(String(v)).text.slice(0, VALUE_MAX)
}

export function readSettingValue(db: Database.Database, key: string): string | null {
  try {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    return r?.value ?? null
  } catch {
    return null
  }
}

/** Append one change. No-op when the value did not change. Returns the row id, or null. */
export function recordSettingChange(db: Database.Database, c: SettingChange): number | null {
  try {
    const oldV = c.oldValue ?? null
    const newV = c.newValue ?? null
    if (oldV === newV) return null
    const info = db.prepare(
      `INSERT INTO setting_changes (key, old_value, new_value, workspace, actor, actor_user_id, via, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(c.key, cleanValue(c.key, oldV), cleanValue(c.key, newV), c.workspace ?? null, c.actor || 'unknown', c.actorUserId ?? null, c.via, c.reason ? redactForStorage(c.reason).text.slice(0, VALUE_MAX) : null)
    return Number(info.lastInsertRowid)
  } catch (err) {
    console.warn(`[setting-changes] could not record a change to ${c.key}:`, (err as Error).message)
    return null
  }
}
