/**
 * Check a note against the event log (obj 902187, docs/design/EVENT-LOG-MEMORY.md
 * §10 "Checking a note against the log"). No model, no writes.
 *
 * `verifyNoteCites(workspace, text)` marks each fact line of a note:
 *
 *   ok         every cite resolves in this workspace's log, and nothing newer
 *   newer      a cited card or decision has events after the cite time
 *              (`⟨newer: card #902150 is done since 2026-12-04⟩`)
 *   missing    a cite does not resolve here (wrong id, another workspace's id,
 *              or a cite that does not parse)
 *   uncited    a fact line with no cite, or `[src: none]`
 *   unchecked  every cite points at a file this reader may not open (a
 *              restricted call, another person's chat file). Never "missing":
 *              that would say something about a file the reader cannot see.
 *
 * `resolveCiteRef` turns one ref back into the log rows it names, so a bot (or
 * a test) can go from a note line to the source event.
 *
 * Reads go through `openMemoryReader`, a read-only handle on ONE file, so a
 * cite can only ever resolve inside the workspace it is checked against.
 */
import type Database from 'better-sqlite3'
import {
  citeTimeText,
  formatCiteRef,
  parseCites,
  renderCiteMark,
  type CiteMark,
  type CiteRef,
  type ParsedCite,
} from '../../../../shared/memory-cite.js'
import { openMemoryReader, toMemoryFileRef } from './store.js'
import type { MemoryFileRef } from '../../../../shared/memory-log.js'

/** Kinds that mean a card moved on after a note was written about it. */
export const CARD_CHANGE_KINDS: readonly string[] = [
  'card.status', 'card.verdict', 'card.pr', 'card.deleted', 'card.moved', 'card.blocked', 'card.needs_secret',
  'session.end', 'decision.raised', 'decision.decided', 'decision.applied', 'decision.withdrawn',
  'ci.check', 'deploy.result',
]
/** Kinds that mean a decision moved on. */
export const DECISION_CHANGE_KINDS: readonly string[] = ['decision.decided', 'decision.applied', 'decision.withdrawn']

export interface CiteSource {
  /** The event id as a cite writes it (`ev 12`, `ev r12`, `ev p12`), or `call 3` for a call row. */
  ref: string
  id: number
  occurred_at: string
  kind: string
  title: string
  card_id: number | null
  decision_id: number | null
  session_id: string | null
  call_id: number | null
  meta: Record<string, unknown>
}

export interface ResolvedRef {
  ref: CiteRef
  text: string
  status: 'found' | 'missing' | 'unchecked'
  /** The rows the ref names: the event itself, or the newest event about the card / session / decision / PR. */
  sources: CiteSource[]
}

export interface NewerChange {
  /** What moved, e.g. `card #902150`. */
  subject: string
  /** One line, e.g. `card #902150 is done since 2026-12-04`. */
  summary: string
  /** The newest event after the cite. */
  event: CiteSource
  count: number
}

export interface LineCheck {
  /** 1-based line number of the item's first line. */
  line: number
  /** The item's text (first line plus folded continuation lines), marks stripped. */
  text: string
  mark: CiteMark
  /** One line saying why, empty for `ok`. */
  detail: string
  cites: ParsedCite[]
  resolved: ResolvedRef[]
  newer: NewerChange[]
}

export interface NoteVerification {
  workspace: string
  /** Fact lines only; headings, blank lines, code and front matter are not checked. */
  lines: LineCheck[]
  counts: Record<CiteMark, number>
}

export interface VerifyOptions {
  /** The reader may open `<ws>.restricted.db` (admins and listed bots, §12). Default false. */
  restricted?: boolean
  /** The reader's own person file (`ev p…`). Absent = person cites are `unchecked`. */
  personUserId?: number | null
  /**
   * Which lines state a fact. `items` (default): list items, the shape of every
   * bot memory file. `all`: also plain paragraph lines (knowledge pages).
   */
  factLines?: 'items' | 'all'
}

// ── Reading ────────────────────────────────────────────────────────────────

interface Readers {
  get(file: 'workspace' | 'restricted' | 'person'): Database.Database | null | 'denied'
  close(): void
}

function readers(workspace: string, opts: VerifyOptions): Readers {
  const open = new Map<string, Database.Database | null>()
  const refFor = (file: 'workspace' | 'restricted' | 'person'): MemoryFileRef | 'denied' => {
    if (file === 'workspace') return { kind: 'workspace', workspace }
    if (file === 'restricted') return opts.restricted ? { kind: 'restricted', workspace } : 'denied'
    const uid = opts.personUserId
    return typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0 ? { kind: 'person', userId: uid } : 'denied'
  }
  return {
    get(file) {
      if (open.has(file)) return open.get(file)!
      const ref = refFor(file)
      if (ref === 'denied') return 'denied'
      const db = openMemoryReader(ref)
      open.set(file, db)
      return db
    },
    close() {
      for (const db of open.values()) db?.close()
      open.clear()
    },
  }
}

interface EventRow {
  id: number; occurred_at: string; kind: string; title: string; card_id: number | null; decision_id: number | null
  session_id: string | null; call_id: number | null; meta: string
}
const COLS = 'id, occurred_at, kind, title, card_id, decision_id, session_id, call_id, meta'
const PREFIX = { workspace: '', restricted: 'r', person: 'p' } as const

function source(file: keyof typeof PREFIX, r: EventRow): CiteSource {
  let meta: Record<string, unknown> = {}
  try {
    const m = JSON.parse(r.meta)
    if (m && typeof m === 'object' && !Array.isArray(m)) meta = m
  } catch { /* keep {} */ }
  return {
    ref: `ev ${PREFIX[file]}${r.id}`, id: r.id, occurred_at: r.occurred_at, kind: r.kind, title: r.title,
    card_id: r.card_id, decision_id: r.decision_id, session_id: r.session_id, call_id: r.call_id, meta,
  }
}

const NEWEST = 'ORDER BY occurred_at DESC, id DESC LIMIT 1'

function resolveWith(rs: Readers, ref: CiteRef): ResolvedRef {
  const text = formatCiteRef(ref)
  const file = ref.kind === 'event' || ref.kind === 'call' ? ref.file : 'workspace'
  const db = rs.get(file)
  if (db === 'denied') return { ref, text, status: 'unchecked', sources: [] }
  if (!db) return { ref, text, status: 'missing', sources: [] }
  let row: EventRow | undefined
  switch (ref.kind) {
    case 'event':
      row = db.prepare(`SELECT ${COLS} FROM events WHERE id = ?`).get(ref.id) as EventRow | undefined
      break
    case 'card':
      row = db.prepare(`SELECT ${COLS} FROM events WHERE card_id = ? ${NEWEST}`).get(ref.id) as EventRow | undefined
      break
    case 'session':
      row = db.prepare(`SELECT ${COLS} FROM events WHERE session_id = ? ${NEWEST}`).get(ref.id) as EventRow | undefined
      break
    case 'decision':
      row = db.prepare(`SELECT ${COLS} FROM events WHERE decision_id = ? ${NEWEST}`).get(ref.id) as EventRow | undefined
      break
    case 'pr':
      row = db.prepare(
        `SELECT ${COLS} FROM events WHERE json_extract(meta, '$.pr_number') = ? ${NEWEST}`,
      ).get(ref.number) as EventRow | undefined
      break
    case 'call': {
      const call = db.prepare('SELECT id, started_at, title FROM calls WHERE id = ?').get(ref.id) as
        | { id: number; started_at: string; title: string }
        | undefined
      if (!call) return { ref, text, status: 'missing', sources: [] }
      row = (db.prepare(`SELECT ${COLS} FROM events WHERE call_id = ? AND kind = 'call.recorded' ${NEWEST}`).get(ref.id) as EventRow | undefined)
        ?? { id: 0, occurred_at: call.started_at, kind: 'call.recorded', title: call.title, card_id: null, decision_id: null, session_id: null, call_id: call.id, meta: '{}' }
      const src = source(file, row)
      if (row.id === 0) src.ref = `call ${PREFIX[file]}${call.id}`
      return { ref, text, status: 'found', sources: [src] }
    }
  }
  return row ? { ref, text, status: 'found', sources: [source(file, row)] } : { ref, text, status: 'missing', sources: [] }
}

/**
 * Resolve one ref (a parsed ref, or the text of one, e.g. `ev 12`, `card #9`)
 * back to its source rows in this workspace's log.
 */
export function resolveCiteRef(workspace: string, ref: CiteRef, opts: VerifyOptions = {}): ResolvedRef {
  toMemoryFileRef(workspace) // throws on a bad slug before any file is touched
  const rs = readers(workspace, opts)
  try {
    return resolveWith(rs, ref)
  } finally {
    rs.close()
  }
}

// ── Newer events ───────────────────────────────────────────────────────────

const day = (iso: string) => iso.slice(0, 10)

function newerFor(
  db: Database.Database,
  column: 'card_id' | 'decision_id',
  id: number,
  kinds: readonly string[],
  cutoff: string,
  exclude: number[],
): { newest: EventRow; count: number; status: EventRow | null } | null {
  const ph = kinds.map(() => '?').join(', ')
  const ex = exclude.length ? ` AND id NOT IN (${exclude.map(() => '?').join(', ')})` : ''
  const where = `${column} = ? AND kind IN (${ph}) AND occurred_at > ?${ex}`
  const params = [id, ...kinds, cutoff, ...exclude]
  const count = (db.prepare(`SELECT COUNT(*) AS n FROM events WHERE ${where}`).get(...params) as { n: number }).n
  if (!count) return null
  const newest = db.prepare(`SELECT ${COLS} FROM events WHERE ${where} ${NEWEST}`).get(...params) as EventRow
  const status = column === 'card_id'
    ? (db.prepare(`SELECT ${COLS} FROM events WHERE ${where} AND kind = 'card.status' ${NEWEST}`).get(...params) as EventRow | undefined) ?? null
    : null
  return { newest, count, status }
}

function metaOf(r: EventRow): Record<string, unknown> {
  try { return JSON.parse(r.meta) ?? {} } catch { return {} }
}

// ── Lines ──────────────────────────────────────────────────────────────────

const ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s+\S/
const HEADING = /^\s{0,3}#{1,6}\s/
const FENCE = /^\s{0,3}(```|~~~)/
const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/
const TABLE_SEP = /^\s*\|?\s*:?-{3,}/
const COMMENT = /^\s*<!--.*-->\s*$/

interface Item { line: number; text: string }

/** The fact lines of a note: list items with their continuation lines (and, for `all`, paragraph lines). */
export function factItems(text: string, mode: 'items' | 'all' = 'items'): Item[] {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const items: Item[] = []
  let fence = false
  let front = lines[0]?.trim() === '---'
  let cur: Item | null = null
  lines.forEach((line, i) => {
    if (front) {
      if (i > 0 && line.trim() === '---') front = false
      return
    }
    if (FENCE.test(line)) { fence = !fence; cur = null; return }
    if (fence) return
    if (!line.trim() || HEADING.test(line) || RULE.test(line) || COMMENT.test(line) || TABLE_SEP.test(line)) { cur = null; return }
    if (ITEM.test(line)) {
      cur = { line: i + 1, text: line.trim() }
      items.push(cur)
      return
    }
    if (cur && /^\s+\S/.test(line)) {
      cur.text += ` ${line.trim()}`
      return
    }
    cur = null
    if (mode === 'all') items.push({ line: i + 1, text: line.trim() })
  })
  return items
}

const MINUTE = 60_000

/**
 * Mark every fact line of a note against one workspace's log. Never throws for
 * note content; throws only on an invalid workspace slug.
 */
export function verifyNoteCites(workspace: string, text: string, opts: VerifyOptions = {}): NoteVerification {
  toMemoryFileRef(workspace)
  const counts = { ok: 0, newer: 0, missing: 0, uncited: 0, unchecked: 0 } as Record<CiteMark, number>
  const out: LineCheck[] = []
  const rs = readers(workspace, opts)
  try {
    for (const item of factItems(text, opts.factLines ?? 'items')) {
      const cites = parseCites(item.text)
      const check: LineCheck = { line: item.line, text: item.text, mark: 'ok', detail: '', cites, resolved: [], newer: [] }
      const real = cites.filter(c => !c.none)
      if (real.length === 0) {
        check.mark = 'uncited'
        check.detail = cites.length ? 'the cite says no source was found' : 'no source cited on this line'
      } else {
        const bad = real.flatMap(c => c.errors)
        check.resolved = real.flatMap(c => c.refs).map(r => resolveWith(rs, r))
        const missing = check.resolved.filter(r => r.status === 'missing').map(r => r.text)
        if (missing.length || bad.length) {
          check.mark = 'missing'
          check.detail = [
            missing.length ? `${missing.join(', ')} not in this workspace's log` : '',
            bad.length ? `cannot read ${bad.map(b => `"${b}"`).join(', ')}` : '',
          ].filter(Boolean).join('; ')
        } else if (check.resolved.every(r => r.status === 'unchecked')) {
          check.mark = 'unchecked'
          check.detail = 'cites a file this reader may not open'
        } else {
          check.newer = newerOnLine(rs, real, check.resolved)
          if (check.newer.length) {
            check.mark = 'newer'
            check.detail = check.newer.map(n => n.summary).join('; ')
          }
        }
      }
      counts[check.mark]++
      out.push(check)
    }
  } finally {
    rs.close()
  }
  return { workspace, lines: out, counts }
}

function newerOnLine(rs: Readers, cites: ParsedCite[], resolved: ResolvedRef[]): NewerChange[] {
  const db = rs.get('workspace')
  if (!db || db === 'denied') return []
  // The line's own time: its cite time (the end of that minute), or the newest event it cites.
  const citedEvents = resolved.filter(r => r.ref.kind === 'event' && r.ref.file === 'workspace').flatMap(r => r.sources)
  const citeTimes = cites.map(c => c.time).filter((t): t is string => !!t).map(t => Date.parse(t) + MINUTE - 1)
  const evTimes = citedEvents.map(s => Date.parse(s.occurred_at)).filter(t => !Number.isNaN(t))
  if (!citeTimes.length && !evTimes.length) return []
  const cutoff = new Date(Math.max(...citeTimes, ...evTimes)).toISOString()
  const exclude = citedEvents.map(s => s.id)

  const cards = new Set<number>()
  const decisions = new Set<number>()
  for (const r of resolved) {
    if (r.ref.kind === 'card') cards.add(r.ref.id)
    if (r.ref.kind === 'decision') decisions.add(r.ref.id)
    if (r.ref.kind === 'event' && r.ref.file === 'workspace') {
      for (const s of r.sources) {
        if (s.card_id) cards.add(s.card_id)
        if (s.decision_id) decisions.add(s.decision_id)
      }
    }
  }
  const changes: NewerChange[] = []
  for (const id of [...cards].sort((a, b) => a - b)) {
    const n = newerFor(db, 'card_id', id, CARD_CHANGE_KINDS, cutoff, exclude)
    if (!n) continue
    const st = n.status ? metaOf(n.status).to : null
    const summary = typeof st === 'string' && n.status
      ? `card #${id} is ${st} since ${day(n.status.occurred_at)}`
      : `card #${id}: ${n.newest.title || n.newest.kind} (${citeTimeText(n.newest.occurred_at)})`
    changes.push({ subject: `card #${id}`, summary: n.count > 1 ? `${summary}, ${n.count} newer events` : summary, event: source('workspace', n.newest), count: n.count })
  }
  for (const id of [...decisions].sort((a, b) => a - b)) {
    const n = newerFor(db, 'decision_id', id, DECISION_CHANGE_KINDS, cutoff, exclude)
    if (!n) continue
    changes.push({
      subject: `decision ${id}`,
      summary: `decision ${id} ${n.newest.kind.replace(/^decision\./, '')} since ${day(n.newest.occurred_at)}`,
      event: source('workspace', n.newest),
      count: n.count,
    })
  }
  return changes
}

/**
 * The note with each checked line's mark appended (`… [src: …] ⟨newer: …⟩`).
 * For the PROMPT copy only; `stripCiteMarks` removes them before a save.
 */
export function annotateNote(text: string, v: NoteVerification): string {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  for (const c of v.lines) {
    const mark = renderCiteMark(c.mark, c.detail)
    if (mark) lines[c.line - 1] = `${lines[c.line - 1].replace(/\s+$/, '')} ${mark}`
  }
  return lines.join('\n')
}

/** One line for a prompt: how many lines carry which mark. '' when every line is ok. */
export function marksSummary(v: NoteVerification): string {
  const parts = (['newer', 'missing', 'uncited', 'unchecked'] as const).filter(m => v.counts[m]).map(m => `${v.counts[m]} ${m}`)
  return parts.length ? `${parts.join(', ')} of ${v.lines.length} lines` : ''
}
