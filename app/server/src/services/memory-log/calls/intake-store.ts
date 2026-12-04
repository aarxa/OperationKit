/**
 * `mci_` intake tokens and the unsorted-call queue (obj 902184, §6).
 * Tables: db/schema/memory-calls.ts. Same token pattern as production intake (`opi_`):
 * random 24 bytes, shown once, stored as a sha256 hash, the row fixes the workspace.
 */
import crypto from 'crypto'
import type Database from 'better-sqlite3'
import { CALL_INTAKE_TOKEN_PREFIX, type NormalizedCall } from '../../../../../shared/memory-log.js'
import { redactForLog } from '../store.js'

export interface CallIntakeTokenRow {
  id: number
  workspace: string
  name: string
  token_prefix: string
  created_by: number | null
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

const TOKEN_COLUMNS = 'id, workspace, name, token_prefix, created_by, created_at, last_used_at, revoked_at'
const hashToken = (t: string) => crypto.createHash('sha256').update(t, 'utf8').digest('hex')

export function createCallIntakeToken(db: Database.Database, input: { workspace: string; name: string; createdBy: number | null }): { token: string; row: CallIntakeTokenRow } {
  const token = `${CALL_INTAKE_TOKEN_PREFIX}${crypto.randomBytes(24).toString('base64url')}`
  const info = db.prepare(
    'INSERT INTO memory_call_intake_tokens (workspace, name, token_hash, token_prefix, created_by) VALUES (?, ?, ?, ?, ?)',
  ).run(input.workspace, input.name, hashToken(token), token.slice(0, CALL_INTAKE_TOKEN_PREFIX.length + 6), input.createdBy)
  const row = db.prepare(`SELECT ${TOKEN_COLUMNS} FROM memory_call_intake_tokens WHERE id = ?`).get(Number(info.lastInsertRowid)) as CallIntakeTokenRow
  return { token, row }
}

export function listCallIntakeTokens(db: Database.Database, workspace?: string | null): CallIntakeTokenRow[] {
  return workspace
    ? db.prepare(`SELECT ${TOKEN_COLUMNS} FROM memory_call_intake_tokens WHERE workspace = ? ORDER BY id DESC`).all(workspace) as CallIntakeTokenRow[]
    : db.prepare(`SELECT ${TOKEN_COLUMNS} FROM memory_call_intake_tokens ORDER BY id DESC`).all() as CallIntakeTokenRow[]
}

export function revokeCallIntakeToken(db: Database.Database, id: number): boolean {
  return db.prepare("UPDATE memory_call_intake_tokens SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL").run(id).changes > 0
}

/** The live token row, or null (unknown, revoked, or not an `mci_` token). Constant-time on the hash. */
export function resolveCallIntakeToken(db: Database.Database, token: string | null | undefined): CallIntakeTokenRow | null {
  if (!token || !token.startsWith(CALL_INTAKE_TOKEN_PREFIX) || token.length > 200) return null
  const hash = hashToken(token)
  const row = db.prepare(`SELECT ${TOKEN_COLUMNS}, token_hash FROM memory_call_intake_tokens WHERE token_hash = ? AND revoked_at IS NULL`)
    .get(hash) as (CallIntakeTokenRow & { token_hash: string }) | undefined
  if (!row) return null
  const a = Buffer.from(row.token_hash, 'hex')
  const b = Buffer.from(hash, 'hex')
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  const { token_hash: _h, ...rest } = row
  return rest
}

export function touchCallIntakeToken(db: Database.Database, id: number): void {
  try { db.prepare("UPDATE memory_call_intake_tokens SET last_used_at = datetime('now') WHERE id = ?").run(id) } catch { /* best effort */ }
}

// ── Unsorted queue ──────────────────────────────────────────────────────────

export interface UnsortedCallRow {
  id: number
  uid: string
  source: string
  title: string
  started_at: string
  reason: string
  suggested_workspace: string | null
  status: 'pending' | 'assigned' | 'dismissed'
  assigned_workspace: string | null
  decided_by: number | null
  decided_at: string | null
  created_at: string
}

const INBOX_COLUMNS = 'id, uid, source, title, started_at, reason, suggested_workspace, status, assigned_workspace, decided_by, decided_at, created_at'

/** The call with every transcript string redacted, so nothing secret sits in the main DB. */
function redactedPayload(call: NormalizedCall): string {
  const r = (s: string | null | undefined) => (s ? redactForLog(s).text : s ?? null)
  return JSON.stringify({
    ...call,
    title: r(call.title),
    consent_basis: r(call.consent_basis),
    segments: call.segments.map(s => ({ ...s, text: r(s.text) })),
  })
}

/**
 * Park a call no workspace could be chosen for. A uid already in the queue is left
 * as it is (idempotent). Returns the queue row id.
 */
export function queueUnsortedCall(db: Database.Database, call: NormalizedCall, reason: string, suggested: string | null = null): number {
  const title = redactForLog(call.title).text.slice(0, 500)
  db.prepare(
    `INSERT INTO memory_call_inbox (uid, source, title, started_at, reason, suggested_workspace, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(uid) DO NOTHING`,
  ).run(call.uid, call.source, title, call.started_at, reason.slice(0, 200), suggested, redactedPayload(call))
  return (db.prepare('SELECT id FROM memory_call_inbox WHERE uid = ?').get(call.uid) as { id: number }).id
}

export function listUnsortedCalls(db: Database.Database, status: 'pending' | 'all' = 'pending'): UnsortedCallRow[] {
  return status === 'all'
    ? db.prepare(`SELECT ${INBOX_COLUMNS} FROM memory_call_inbox ORDER BY id DESC LIMIT 500`).all() as UnsortedCallRow[]
    : db.prepare(`SELECT ${INBOX_COLUMNS} FROM memory_call_inbox WHERE status = 'pending' ORDER BY id DESC LIMIT 500`).all() as UnsortedCallRow[]
}

export function unsortedCallPayload(db: Database.Database, id: number): { row: UnsortedCallRow; call: NormalizedCall } | null {
  const row = db.prepare(`SELECT ${INBOX_COLUMNS}, payload_json FROM memory_call_inbox WHERE id = ?`).get(id) as (UnsortedCallRow & { payload_json: string }) | undefined
  if (!row) return null
  const { payload_json, ...rest } = row
  return { row: rest, call: JSON.parse(payload_json) as NormalizedCall }
}

export function decideUnsortedCall(db: Database.Database, id: number, decision: { status: 'assigned' | 'dismissed'; workspace: string | null; by: number | null }): boolean {
  return db.prepare(
    `UPDATE memory_call_inbox SET status = ?, assigned_workspace = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ? AND status = 'pending'`,
  ).run(decision.status, decision.workspace, decision.by, id).changes > 0
}
