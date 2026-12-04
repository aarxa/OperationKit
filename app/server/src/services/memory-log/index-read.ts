/**
 * Reading the derived index (obj 902186, EVENT-LOG-MEMORY.md §9): entity
 * lookups and digests, behind the same "who may search" scope as memory search
 * (services/memory-log/search.ts `MemoryScope`). Read-only handles only.
 *
 * Every pointer comes back with the source event (or call segment) it names and
 * a `[src: …]` cite, so a reader can jump straight to `memory_read` on the raw
 * row. The index is a shortcut, never the answer: when it lags or is missing,
 * search the log (`searchMemory`) instead.
 *
 * Scope rules (same as search):
 *   - `all`    every pointer and digest in the file (+ the restricted file for admins).
 *   - `own`    a card worker: pointers on its card's events and its linked calls;
 *              digests of its card, its sessions and its linked calls.
 *   - `filter` a member limited to their cards: pointers on the cards they can open
 *              and on calls; digests of those cards, their sessions and calls.
 *   Listing every entity and day digests read the whole file, so they need `all`.
 */
import type Database from 'better-sqlite3'
import { MEMORY_ENTITY_KINDS, MEMORY_DIGEST_SCOPES, type MemoryDigestScope, type MemoryEntityKind, type MemoryFileKind } from '../../../../shared/memory-log.js'
import { openMemoryReader, toMemoryFileRef } from './store.js'
import { MemoryQueryError, callAllowed, citeTime, eventRef, gateRows, hhmmss, type MemoryScope } from './search.js'
import { companyKey, personKey } from './index-layer.js'
import { ruleSubjectKey } from './rules.js'
import { cardIdFromSessionId } from './ingest/core.js'

type ReadFile = Exclude<MemoryFileKind, 'person'>

function filesOf(scope: MemoryScope): ReadFile[] {
  return scope.restricted ? ['workspace', 'restricted'] : ['workspace']
}

function withReader<T>(scope: MemoryScope, file: ReadFile, fn: (db: Database.Database) => T, fallback: T): T {
  const db = openMemoryReader(toMemoryFileRef({ kind: file, workspace: scope.workspace }))
  if (!db) return fallback
  try {
    // A file written before the index existed has no entity_refs table yet: nothing indexed.
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entity_refs'`).get()) return fallback
    return fn(db)
  } finally { db.close() }
}

const PREFIX: Record<ReadFile, string> = { workspace: '', restricted: 'r' }

// ── Keys ────────────────────────────────────────────────────────────────────

export function parseEntityKind(raw: unknown): MemoryEntityKind {
  const k = String(raw ?? '').trim().toLowerCase()
  if (!(MEMORY_ENTITY_KINDS as readonly string[]).includes(k)) {
    throw new MemoryQueryError('bad_kind', `kind must be one of ${MEMORY_ENTITY_KINDS.join(', ')}`)
  }
  return k as MemoryEntityKind
}

/** Normalize a key the way the indexer stored it (an email, `#123`, a rule's wording…). */
export function normalizeEntityKey(kind: MemoryEntityKind, raw: unknown): string {
  const v = String(raw ?? '').trim()
  if (!v || v.length > 300) throw new MemoryQueryError('bad_key', 'key is required (1-300 chars)')
  let key: string | null
  switch (kind) {
    case 'person': key = /^(?:name|user):/i.test(v) ? personKey(v.replace(/^name:/i, '')) ?? null : personKey(v); break
    case 'company': key = companyKey(v); break
    case 'rule': key = ruleSubjectKey(v) || null; break
    default: {
      const n = Number(v.replace(/^#/, ''))
      key = Number.isSafeInteger(n) && n > 0 ? String(n) : null
    }
  }
  if (!key) throw new MemoryQueryError('bad_key', `key is not a valid ${kind}`)
  return key
}

// ── Entity lookup ───────────────────────────────────────────────────────────

export interface EntityPointer {
  ref: string
  cite: string
  source: 'event' | 'call_segment'
  file: ReadFile
  event_id: number | null
  segment_id: number | null
  call_id: number | null
  card_id: number | null
  kind: string
  title: string
  at: string
  role: string
  label: string | null
}

interface PointerRow {
  event_id: number; segment_id: number; call_id: number | null; at: string; role: string; label: string | null
  e_kind: string | null; e_title: string | null; e_card: number | null; e_call: number | null
  s_call: number | null; s_start: number | null; c_title: string | null; c_started: string | null
}

const LOOKUP_MAX = 50
const LOOKUP_SCAN = 2_000

/**
 * Every pointer to one entity the caller may see, newest first, each with the
 * event or segment it names and a cite. A key nobody indexed is a 404.
 */
export function lookupEntity(scope: MemoryScope, kindRaw: unknown, keyRaw: unknown, opts: { limit?: unknown; cursor?: unknown } = {}): {
  workspace: string
  entity: { kind: MemoryEntityKind; key: string; label: string | null; refs: number; first_at: string | null; last_at: string | null }
  pointers: EntityPointer[]
  next_cursor: string | null
} {
  const kind = parseEntityKind(kindRaw)
  const key = normalizeEntityKey(kind, keyRaw)
  const limitRaw = opts.limit === undefined || opts.limit === '' ? 20 : Number(opts.limit)
  if (!Number.isInteger(limitRaw) || limitRaw < 1) throw new MemoryQueryError('bad_param', 'limit must be a positive integer')
  const limit = Math.min(limitRaw, LOOKUP_MAX)
  const offset = opts.cursor === undefined || opts.cursor === '' ? 0 : Number(opts.cursor)
  if (!Number.isInteger(offset) || offset < 0 || offset > LOOKUP_SCAN) throw new MemoryQueryError('bad_cursor', 'cursor is not valid')

  const all: EntityPointer[] = []
  for (const file of filesOf(scope)) {
    withReader(scope, file, db => {
      const rows = db.prepare(
        `SELECT r.event_id, r.segment_id, r.call_id, r.at, r.role, r.label,
                e.kind AS e_kind, e.title AS e_title, e.card_id AS e_card, e.call_id AS e_call,
                s.call_id AS s_call, s.start_ms AS s_start, c.title AS c_title, c.started_at AS c_started
           FROM entity_refs r
           LEFT JOIN events e ON r.event_id > 0 AND e.id = r.event_id
           LEFT JOIN call_segments s ON r.segment_id > 0 AND s.id = r.segment_id
           LEFT JOIN calls c ON c.id = s.call_id
          WHERE r.entity_kind = ? AND r.entity_key = ?
          ORDER BY r.at DESC, r.event_id DESC, r.segment_id DESC
          LIMIT ?`,
      ).all(kind, key, LOOKUP_SCAN) as PointerRow[]
      // A pointer whose row is gone (index behind a purge) is dropped: the log wins.
      const live = rows.filter(r => (r.event_id > 0 ? r.e_kind !== null : r.s_call !== null))
      const gated = gateRows(scope.cards, live.map(r => ({ ...r, card_id: r.e_card, call_id: r.event_id > 0 ? r.e_call : r.s_call })), db)
      for (const r of gated) {
        if (r.event_id > 0) {
          const refs = [r.e_card ? `card #${r.e_card}` : null, eventRef(file, r.event_id)].filter(Boolean)
          all.push({
            ref: eventRef(file, r.event_id), cite: `[src: ${refs.join(' · ')} · ${citeTime(r.at)}]`, source: 'event', file,
            event_id: r.event_id, segment_id: null, call_id: r.e_call, card_id: r.e_card, kind: r.e_kind as string,
            title: r.e_title ?? '', at: r.at, role: r.role, label: r.label,
          })
        } else {
          const callRef = `call ${PREFIX[file]}${r.s_call}@${hhmmss(r.s_start)}`
          all.push({
            ref: callRef, cite: `[src: ${callRef} · ${citeTime(r.c_started)}]`, source: 'call_segment', file,
            event_id: null, segment_id: r.segment_id, call_id: r.s_call, card_id: null, kind: 'call.segment',
            title: r.c_title ?? '', at: r.at, role: r.role, label: r.label,
          })
        }
      }
    }, undefined)
  }
  if (!all.length) throw new MemoryQueryError('not_found', `No ${kind} "${key}" in this workspace's index`, 404)
  all.sort((a, b) => b.at.localeCompare(a.at))
  const labels = all.filter(p => p.label)
  return {
    workspace: scope.workspace,
    entity: {
      kind, key, label: labels[0]?.label ?? null, refs: all.length,
      first_at: all[all.length - 1]?.at ?? null, last_at: all[0]?.at ?? null,
    },
    pointers: all.slice(offset, offset + limit),
    next_cursor: all.length > offset + limit ? String(offset + limit) : null,
  }
}

// ── Entity list (whole file: `all` callers only) ────────────────────────────

export interface EntityListRow { kind: string; key: string; label: string | null; refs: number; first_at: string; last_at: string; file: ReadFile }

export function listEntities(scope: MemoryScope, opts: { kind?: unknown; q?: unknown; limit?: unknown } = {}): { workspace: string; entities: EntityListRow[] } {
  if (scope.cards.kind !== 'all') {
    throw new MemoryQueryError('index_list_not_allowed', 'Listing every entity reads the whole workspace, and this caller may only see some of its cards. Look one up by kind and key instead.', 403)
  }
  const kind = opts.kind === undefined || opts.kind === '' ? null : parseEntityKind(opts.kind)
  const q = typeof opts.q === 'string' && opts.q.trim() ? opts.q.trim().toLowerCase().slice(0, 100) : null
  const limitRaw = opts.limit === undefined || opts.limit === '' ? 50 : Number(opts.limit)
  if (!Number.isInteger(limitRaw) || limitRaw < 1) throw new MemoryQueryError('bad_param', 'limit must be a positive integer')
  const limit = Math.min(limitRaw, 200)
  const like = q ? `%${q.replace(/[\\%_]/g, c => `\\${c}`)}%` : null
  const out: EntityListRow[] = []
  for (const file of filesOf(scope)) {
    withReader(scope, file, db => {
      const where: string[] = []
      const ps: unknown[] = []
      if (kind) { where.push('entity_kind = ?'); ps.push(kind) }
      if (like) { where.push(`(entity_key LIKE ? ESCAPE '\\' OR lower(label) LIKE ? ESCAPE '\\')`); ps.push(like, like) }
      const rows = db.prepare(
        `SELECT entity_kind AS kind, entity_key AS key, label, refs, first_at, last_at FROM entities
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY last_at DESC LIMIT ?`,
      ).all(...ps, limit) as Omit<EntityListRow, 'file'>[]
      for (const r of rows) out.push({ ...r, file })
    }, undefined)
  }
  out.sort((a, b) => b.last_at.localeCompare(a.last_at))
  return { workspace: scope.workspace, entities: out.slice(0, limit) }
}

// ── Digests ─────────────────────────────────────────────────────────────────

export interface DigestView {
  id: number
  file: ReadFile
  scope: MemoryDigestScope
  scope_key: string
  summary: string
  /** The rows the summary rests on, as refs a reader can pass to memory_read. */
  cites: string[]
  through_event_id: number
  created_at: string
  superseded_by: number | null
}

interface DigestRow { id: number; scope: MemoryDigestScope; scope_key: string; summary: string; cites: string; through_event_id: number; created_at: string; superseded_by: number | null }

function parseScope(raw: unknown): MemoryDigestScope {
  const v = String(raw ?? '').trim().toLowerCase()
  if (!(MEMORY_DIGEST_SCOPES as readonly string[]).includes(v)) throw new MemoryQueryError('bad_scope', `scope must be one of ${MEMORY_DIGEST_SCOPES.join(', ')}`)
  return v as MemoryDigestScope
}

function cardVisible(scope: MemoryScope, cardId: number): boolean {
  const g = scope.cards
  return g.kind === 'all' || (g.kind === 'own' && g.cardId === cardId) || (g.kind === 'filter' && g.allow([cardId]).has(cardId))
}

/**
 * The current digest of one session, card, call or day (with `history=1`, the
 * superseded ones too). Call keys are per file: `12` (workspace) or `r12`
 * (restricted, admins only). A digest the caller may not see is a 404.
 */
export function readDigest(scope: MemoryScope, scopeRaw: unknown, keyRaw: unknown, opts: { history?: unknown } = {}): { workspace: string; digest: DigestView; history: DigestView[] } {
  const which = parseScope(scopeRaw)
  const rawKey = String(keyRaw ?? '').trim()
  const notFound = () => new MemoryQueryError('not_found', `No ${which} digest "${rawKey.slice(0, 80)}" for this caller`, 404)
  let file: ReadFile = 'workspace'
  let key = rawKey
  switch (which) {
    case 'card': {
      const n = Number(rawKey.replace(/^#/, ''))
      if (!Number.isSafeInteger(n) || n <= 0) throw new MemoryQueryError('bad_key', 'card digest key must be a card number')
      if (!cardVisible(scope, n)) throw notFound()
      key = String(n)
      break
    }
    case 'session': {
      if (!/^[A-Za-z0-9._:-]{1,120}$/.test(rawKey)) throw new MemoryQueryError('bad_key', 'session digest key must be a session id')
      break
    }
    case 'call': {
      const m = /^(r?)(\d{1,15})$/i.exec(rawKey)
      if (!m) throw new MemoryQueryError('bad_key', 'call digest key must be a call id (12, or r12 for a restricted call)')
      if (m[1]) { if (!scope.restricted) throw notFound(); file = 'restricted' }
      key = String(Number(m[2]))
      break
    }
    case 'day': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawKey)) throw new MemoryQueryError('bad_key', 'day digest key must be YYYY-MM-DD (UTC)')
      if (scope.cards.kind !== 'all') throw new MemoryQueryError('index_list_not_allowed', 'A day digest covers the whole workspace, and this caller may only see some of its cards.', 403)
      break
    }
  }
  const history = opts.history === '1' || opts.history === 'true' || opts.history === true
  const found = withReader(scope, file, db => {
    if (which === 'session') {
      // A session belongs to the card in its events (or its id): visible only with that card.
      const ev = db.prepare('SELECT card_id FROM events WHERE session_id = ? AND card_id IS NOT NULL LIMIT 1').get(key) as { card_id: number } | undefined
      const cardId = ev?.card_id ?? cardIdFromSessionId(key)
      if (cardId ? !cardVisible(scope, cardId) : scope.cards.kind !== 'all') return null
    }
    if (which === 'call' && file === 'workspace' && !callAllowed(db, scope.cards, Number(key))) return null
    const rows = db.prepare('SELECT * FROM digests WHERE scope = ? AND scope_key = ? ORDER BY id DESC').all(which, key) as DigestRow[]
    return rows.length ? rows : null
  }, null)
  if (!found) throw notFound()
  const view = (r: DigestRow): DigestView => {
    let cites: Array<{ kind: string; id: number }> = []
    try { cites = JSON.parse(r.cites) } catch { /* shown as none */ }
    return {
      id: r.id, file, scope: r.scope, scope_key: r.scope_key, summary: r.summary,
      cites: cites.map(c => (c.kind === 'segment' ? `segment ${PREFIX[file]}${c.id}` : eventRef(file, c.id))),
      through_event_id: r.through_event_id, created_at: r.created_at, superseded_by: r.superseded_by,
    }
  }
  const current = found.find(r => r.superseded_by === null)
  if (!current) throw notFound()
  return { workspace: scope.workspace, digest: view(current), history: history ? found.filter(r => r !== current).map(view) : [] }
}
