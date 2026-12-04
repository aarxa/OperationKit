/**
 * Who may search which memory file, and how much (obj 902183,
 * docs/design/EVENT-LOG-MEMORY.md §8 "Routes" and "Who may search inside a workspace").
 *
 * The workspace ALWAYS comes from the caller, never from a free parameter:
 *
 * | caller                              | workspace                                   | rows                         | SQL |
 * |-------------------------------------|---------------------------------------------|------------------------------|-----|
 * | admin (browser, or own key)         | any existing workspace (`?workspace=`)       | whole file (+ restricted file with the browser cookie only) | yes |
 * | member, `all` card visibility       | a workspace they are in                      | whole file                   | yes |
 * | member, own-cards visibility        | a workspace they are in                      | cards they can open + calls  | no  |
 * | agent key (`cc_live_`)              | one of the key's workspaces ∩ the user's     | as its user                  | as its user |
 * | agent key with no workspace list    | refused                                      | —                            | —   |
 * | card worker (internal mirror)       | its card's workspace                         | its own card (+ linked calls); whole file when `memory_worker_scope='workspace'` | only when widened |
 * | card browser / session token on the public route | refused (workers use the internal mirror) | — | — |
 *
 * Membership is checked HERE, never assumed from an upstream guard.
 */
import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import { getDb } from '../../db/index.js'
import type { AuthRequest } from '../../middleware/auth.js'
import { visibilityClauseFor, type ControlUser } from '../../lib/agent-control.js'
import { readSetting } from '../../lib/install-defaults.js'
import { toMemoryFileRef } from './store.js'
import type { MemoryCardGate, MemoryScope } from './search.js'

// ── Switches ────────────────────────────────────────────────────────────────

/** §13 step 2: the search tools exist only when this is '1' (no row = off). Env CC_MEMORY_TOOLS_ENABLED wins. */
export const MEMORY_TOOLS_SETTING = 'memory_tools_enabled'
/** §15 question 3: what a card worker may search. 'own_card' (default) | 'workspace'. */
export const MEMORY_WORKER_SCOPE_SETTING = 'memory_worker_scope'

export function memoryToolsEnabled(db?: Database.Database): boolean {
  const env = (process.env.CC_MEMORY_TOOLS_ENABLED || '').trim()
  if (env) return env === '1'
  return readSetting(MEMORY_TOOLS_SETTING, db) === '1'
}

export function memoryWorkerScope(db?: Database.Database): 'own_card' | 'workspace' {
  return readSetting(MEMORY_WORKER_SCOPE_SETTING, db) === 'workspace' ? 'workspace' : 'own_card'
}

// ── Access ──────────────────────────────────────────────────────────────────

export interface MemoryAccess {
  scope: MemoryScope
  sqlAllowed: boolean
  /** person:<id> | key:<id> | card:<id> — rate limit + query log key. */
  caller: string
}

export type MemoryAccessResult = { ok: true; access: MemoryAccess } | { ok: false; status: number; code: string; error: string }

const deny = (status: number, code: string, error: string): MemoryAccessResult => ({ ok: false, status, code, error })

interface Membership { workspace: string; objective_visibility: string | null }

function validSlug(ws: string): boolean {
  try { toMemoryFileRef({ kind: 'workspace', workspace: ws }); return true } catch { return false }
}

function workspaceExists(db: Database.Database, ws: string): boolean {
  try { return !!db.prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(ws) } catch { return false }
}

/**
 * A person (browser cookie, legacy key or named agent key) on `/api/memory/*`.
 * `requested` is `?workspace=` / body `workspace`.
 */
export function memoryAccessForRequest(req: AuthRequest, requested: unknown, db: Database.Database = getDb()): MemoryAccessResult {
  const user = req.user
  if (!user) return deny(401, 'auth_required', 'Authentication required')
  if (req.sessionFile || req.cardBrowser || req.authVia === 'session_token' || req.authVia === 'card_browser') {
    return deny(403, 'use_internal_route', 'A card session searches memory through /api/internal/objectives/:id/memory-log/* with its own token')
  }
  const key = req.agentKey ?? null
  if (key && key.workspaces === null) {
    return deny(403, 'key_needs_workspace_list', `Agent key '${key.label}' has no workspace list; memory search needs a key limited to named workspaces`)
  }
  const isAdmin = user.role === 'admin'
  const memberships = isAdmin
    ? []
    : (db.prepare('SELECT workspace, objective_visibility FROM user_workspaces WHERE user_id = ? ORDER BY workspace').all(user.id) as Membership[])

  let ws = typeof requested === 'string' ? requested.trim() : ''
  if (!ws) {
    const mine = isAdmin ? null : memberships.map(m => m.workspace)
    const candidates = key ? key.workspaces!.filter(w => !mine || mine.includes(w)) : mine
    if (candidates && candidates.length === 1) ws = candidates[0]
    else return deny(400, 'workspace_required', 'workspace is required (the slug of one workspace you are in)')
  }
  if (!validSlug(ws)) return deny(400, 'bad_workspace', 'workspace is not a valid workspace slug')
  if (key && !key.workspaces!.includes(ws)) {
    return deny(403, 'workspace_forbidden', `Agent key '${key.label}' is not allowed in workspace '${ws}'`)
  }

  let gate: MemoryCardGate
  if (isAdmin) {
    if (!workspaceExists(db, ws)) return deny(404, 'workspace_not_found', `No workspace '${ws}'`)
    gate = { kind: 'all' }
  } else {
    const m = memberships.find(x => x.workspace === ws)
    if (!m) return deny(403, 'workspace_forbidden', `You are not a member of workspace '${ws}'`)
    if (m.objective_visibility === 'all') {
      gate = { kind: 'all' }
    } else {
      const control: ControlUser = { id: user.id, role: user.role, allowWorkspaces: [ws] }
      gate = {
        kind: 'filter',
        allow: (ids: number[]) => {
          const vis = visibilityClauseFor(control, memberships, ws)
          if (!vis || ids.length === 0) return new Set<number>()
          const rows = db.prepare(
            `SELECT o.id FROM objectives o WHERE o.id IN (${ids.map(() => '?').join(',')}) AND ${vis.sql}`,
          ).all(...ids, ...vis.params) as Array<{ id: number }>
          return new Set(rows.map(r => r.id))
        },
      }
    }
  }
  return {
    ok: true,
    access: {
      scope: {
        workspace: ws,
        cards: gate,
        // Restricted calls: an admin signed in in the browser (the httpOnly cookie) only — never a key
        // (a key never inherits admin powers) and never a Bearer JWT.
        restricted: isAdmin && !key && req.authVia === 'session' && typeof req.cookies?.token === 'string' && !!req.cookies.token,
      },
      sqlAllowed: gate.kind === 'all',
      caller: key ? `key:${key.id}` : `person:${user.id}`,
    },
  }
}

/** A card worker on the internal mirror. `caller` is the card its own session token names. */
export function memoryAccessForCard(caller: { id: number; workspace: string }, db?: Database.Database): MemoryAccessResult {
  if (!validSlug(caller.workspace)) return deny(400, 'bad_workspace', 'This card has no valid workspace')
  const wide = memoryWorkerScope(db) === 'workspace'
  return {
    ok: true,
    access: {
      scope: { workspace: caller.workspace, cards: wide ? { kind: 'all' } : { kind: 'own', cardId: caller.id }, restricted: false },
      sqlAllowed: wide,
      caller: `card:${caller.id}`,
    },
  }
}

// ── Rate limit + query log ──────────────────────────────────────────────────

export type MemoryQueryKind = 'search' | 'read' | 'sql' | 'schema'

/** Per caller per minute (§8 layer 5: 30 SQL queries a minute). */
export const MEMORY_RATE_LIMITS: Record<MemoryQueryKind, number> = { sql: 30, search: 120, read: 240, schema: 60 }

const windows = new Map<string, number[]>()

/** True when the call may go ahead (and counts it). */
export function memoryRateAllow(caller: string, kind: MemoryQueryKind, now = Date.now()): boolean {
  const k = `${caller}|${kind}`
  const since = now - 60_000
  const hits = (windows.get(k) ?? []).filter(t => t > since)
  if (hits.length >= MEMORY_RATE_LIMITS[kind]) { windows.set(k, hits); return false }
  hits.push(now)
  windows.set(k, hits)
  if (windows.size > 5_000) {
    for (const [key, ts] of windows) if (!ts.some(t => t > since)) windows.delete(key)
  }
  return true
}

/** Tests only. */
export function resetMemoryRateLimits(): void {
  windows.clear()
}

export interface MemoryQueryLogEntry {
  caller: string
  workspace: string
  kind: MemoryQueryKind
  text?: string | null
  rows?: number
  ms?: number
  outcome: 'ok' | 'refused' | 'error'
  code?: string | null
}

/** One `memory_query_log` row: a hash of the text, never the text or the result. Never throws. */
export function logMemoryQuery(e: MemoryQueryLogEntry, db?: Database.Database): void {
  try {
    const sha = e.text ? crypto.createHash('sha256').update(e.text, 'utf8').digest('hex') : null
    ;(db ?? getDb()).prepare(
      `INSERT INTO memory_query_log (caller, workspace, kind, text_sha256, rows, ms, outcome, code) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(e.caller, e.workspace, e.kind, sha, Math.max(0, e.rows ?? 0), Math.max(0, Math.round(e.ms ?? 0)), e.outcome, e.code ?? null)
  } catch (err) {
    console.warn('[memory-log] query log write failed:', err instanceof Error ? err.message : err)
  }
}

// ── Health view scope (obj 902191, §16) ─────────────────────────────────────

export interface MemoryHealthAccess {
  workspaces: string[]
  restricted: boolean
  install: boolean
}

export type MemoryHealthAccessResult = { ok: true; access: MemoryHealthAccess } | { ok: false; status: number; code: string; error: string }

/**
 * Whose memory COUNTS a caller may see on `GET /api/memory/status`.
 *
 * | caller                          | workspaces                         | restricted file | install-wide |
 * |---------------------------------|------------------------------------|-----------------|--------------|
 * | admin, browser cookie           | every workspace                    | yes             | yes          |
 * | admin, Bearer JWT               | every workspace                    | no              | yes          |
 * | member                          | the workspaces they are in         | no              | no           |
 * | agent key, card session / card browser | refused (an operator view, not on the agent surface: agentKeyGuard also marks it off-surface) |
 *
 * `requested` (`?workspace=`) narrows to one workspace, which must already be in that list:
 * a scoped caller naming another workspace gets 403, never an empty 200.
 * Counts only: the report never carries row text (health.ts).
 */
export function memoryHealthAccessForRequest(req: AuthRequest, requested: unknown, db: Database.Database = getDb()): MemoryHealthAccessResult {
  const user = req.user
  if (!user) return { ok: false, status: 401, code: 'auth_required', error: 'Authentication required' }
  if (req.sessionFile || req.cardBrowser || req.authVia === 'session_token' || req.authVia === 'card_browser') {
    return { ok: false, status: 403, code: 'not_for_card_sessions', error: 'The memory health view is for people signed in to the app, not card sessions' }
  }
  if (req.agentKey || req.authVia === 'agent_api_key') {
    return { ok: false, status: 403, code: 'not_for_agent_keys', error: 'The memory health view is for people signed in to the app, not agent keys' }
  }
  const isAdmin = user.role === 'admin'
  const list: string[] = (isAdmin
    ? (db.prepare('SELECT slug FROM workspaces ORDER BY slug').all() as Array<{ slug: string }>).map(r => r.slug)
    : (db.prepare('SELECT workspace FROM user_workspaces WHERE user_id = ? ORDER BY workspace').all(user.id) as Array<{ workspace: string }>).map(r => r.workspace)
  ).filter(validSlug)

  const ws = typeof requested === 'string' ? requested.trim() : ''
  if (ws) {
    if (!validSlug(ws)) return { ok: false, status: 400, code: 'bad_workspace', error: 'workspace is not a valid workspace slug' }
    if (!list.includes(ws)) {
      if (isAdmin && !workspaceExists(db, ws)) return { ok: false, status: 404, code: 'workspace_not_found', error: `No workspace '${ws}'` }
      return { ok: false, status: 403, code: 'workspace_forbidden', error: `You may not see memory counts for workspace '${ws}'` }
    }
  }
  return {
    ok: true,
    access: {
      workspaces: ws ? [ws] : list,
      // Same rule as search: restricted calls only for an admin signed in in the browser.
      restricted: isAdmin && req.authVia === 'session' && typeof req.cookies?.token === 'string' && !!req.cookies.token,
      // Install-wide counts (ingest sources, person files) for an admin.
      install: isAdmin,
    },
  }
}
