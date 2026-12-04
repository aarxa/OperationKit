/**
 * Offline recall-quality eval for the event log (obj 902191, docs/design/EVENT-LOG-MEMORY.md §16).
 *
 * A checked-in, synthetic fixture log (`docs/evals/memory-recall/fixture-log.json`) is
 * seeded into a THROWAWAY memory folder through the real writers (`appendEvents` /
 * `appendCall`, so redaction and the file split apply), then a fixed set of questions
 * (`questions.json`) is asked through the real read path (`searchMemory`, the same
 * function `/api/memory/search` and the bot tools use) as a named caller:
 *
 *   - RECALL: every `expect` source event must be in the top `top_k` hits.
 *   - WALL:   no `must_not_return` row (another workspace, a restricted call, another
 *             card) may appear anywhere in the returned hits (up to 50).
 *   - NOTE:   a one-line note is regenerated from the top hit (what a bot would write:
 *             title + the hit's `cite`). When the cite check marks that draft `newer`, the
 *             regenerator does what §10 tells a bot to do with a `newer` line: it reads the
 *             newer event (`readMemoryEvent`, the real read path) and rewrites the line from
 *             it (`follow_newer: false` keeps the first draft). The final line must cite the
 *             `must_cite` event and get the expected mark. The report keeps the first draft's
 *             mark, so "keyword search ranked a stale row first" stays visible.
 *
 * The derived notes in `notes/*.md` are checked line by line against the log with
 * `checkNoteLine`: `ok` (every cite resolves), `newer` (the cited card has later
 * events), `missing` (a cite does not resolve for this reader, or names the wrong
 * card), `uncited` (a claim with no cite). Graded by exact rules, never by a model.
 *
 * Sources are named by `uid` in the fixture (ids are per file and assigned at
 * insert). A call segment is `segment:<call uid>#<seq>`; a call's header event is
 * `call:<call uid>` (the store's own uid for it).
 *
 * The cite parser here is EVAL-LOCAL on purpose: the shared `parseCites` /
 * `verifyNoteCites` belong to card 902187. When that lands, this file should call it
 * and keep its fixtures; the marks and the cite format (§10) are the same.
 *
 * Nothing here touches the live DB or a real memory file: `runRecallEval` refuses a
 * memory folder that already holds anything.
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import type { MemoryEventInput, NormalizedCall } from '../../../../shared/memory-log.js'
import { appendCall, appendEvents, closeMemoryStore, openMemoryReader, toMemoryFileRef } from './store.js'
import { citeTime, readMemoryEvent, searchMemory, type MemoryCardGate, type MemoryHit, type MemoryScope } from './search.js'

// ── Spec ────────────────────────────────────────────────────────────────────

export interface FixtureLog {
  version: number
  workspaces: Record<string, { events: MemoryEventInput[]; calls?: NormalizedCall[] }>
}

export interface EvalCaller {
  workspace: string
  cards: 'all' | { own: number }
  restricted: boolean
}

export type NoteMark = 'ok' | 'newer' | 'missing' | 'uncited'

export interface EvalQuestion {
  id: string
  question: string
  incident?: string
  caller: string
  q: string
  kinds?: string
  company?: string
  card?: number
  top_k?: number
  expect: string[]
  must_not_return?: string[]
  note?: { must_cite: string; q?: string; expect_mark?: NoteMark | NoteMark[]; follow_newer?: boolean }
}

export interface QuestionSet {
  version: number
  callers: Record<string, EvalCaller>
  questions: EvalQuestion[]
  notes?: Array<{ file: string; caller: string }>
}

export interface RecallEvalSpec {
  fixture: FixtureLog
  questions: QuestionSet
  /** note file (as named in questions.notes) → its text */
  notes: Record<string, string>
}

const DEFAULT_TOP_K = 5
const LEAK_SCAN_LIMIT = 50
const MARKS: readonly NoteMark[] = ['ok', 'newer', 'missing', 'uncited']

/** Read the three parts of an eval from a folder laid out like docs/evals/memory-recall/. */
export function loadRecallEvalSpec(dir: string): RecallEvalSpec {
  const fixture = JSON.parse(fs.readFileSync(path.join(dir, 'fixture-log.json'), 'utf8')) as FixtureLog
  const questions = JSON.parse(fs.readFileSync(path.join(dir, 'questions.json'), 'utf8')) as QuestionSet
  const notes: Record<string, string> = {}
  for (const n of questions.notes ?? []) notes[n.file] = fs.readFileSync(path.join(dir, n.file), 'utf8')
  return { fixture, questions, notes }
}

function segmentUid(callUid: string, seq: number): string {
  return `segment:${callUid}#${seq}`
}

/** Every uid the fixture defines, with its workspace (events, call header events, segments). */
function fixtureUids(fx: FixtureLog): Map<string, string> {
  const out = new Map<string, string>()
  for (const [ws, w] of Object.entries(fx.workspaces ?? {})) {
    for (const e of w.events ?? []) out.set(e.uid, ws)
    for (const c of w.calls ?? []) {
      out.set(`call:${c.uid}`, ws)
      for (const s of c.segments ?? []) out.set(segmentUid(c.uid, s.seq), ws)
    }
  }
  return out
}

/**
 * Structural checks. A typo in a `must_not_return` uid would make that leak check pass
 * vacuously, so every uid a question names must exist in the fixture.
 */
export function validateRecallEvalSpec(spec: RecallEvalSpec): string[] {
  const errs: string[] = []
  const { fixture, questions } = spec
  if (!fixture || typeof fixture.workspaces !== 'object') return ['fixture-log: workspaces is required']
  if (!questions || !Array.isArray(questions.questions)) return ['questions: questions[] is required']
  const uids = fixtureUids(fixture)
  const seen = new Set<string>()
  for (const [ws, w] of Object.entries(fixture.workspaces)) {
    try { toMemoryFileRef(ws) } catch { errs.push(`fixture-log: workspace ${JSON.stringify(ws)} is not a valid slug`) }
    for (const e of w.events ?? []) {
      if (seen.has(e.uid)) errs.push(`fixture-log: duplicate uid ${e.uid}`)
      seen.add(e.uid)
    }
  }
  for (const [name, c] of Object.entries(questions.callers ?? {})) {
    if (!fixture.workspaces[c.workspace]) errs.push(`caller ${name}: unknown workspace ${c.workspace}`)
    if (c.cards !== 'all' && !(c.cards && Number.isSafeInteger(c.cards.own))) errs.push(`caller ${name}: cards must be "all" or {own: <card id>}`)
  }
  const ids = new Set<string>()
  for (const q of questions.questions) {
    const where = `question ${q.id ?? '?'}`
    if (!q.id || ids.has(q.id)) errs.push(`${where}: id missing or repeated`)
    ids.add(q.id)
    const caller = questions.callers?.[q.caller]
    if (!caller) { errs.push(`${where}: unknown caller ${q.caller}`); continue }
    if (typeof q.q !== 'string' || !q.q.trim()) errs.push(`${where}: q is required`)
    if (!Array.isArray(q.expect)) errs.push(`${where}: expect[] is required (may be empty)`)
    if (q.top_k !== undefined && (!Number.isInteger(q.top_k) || q.top_k < 1 || q.top_k > 50)) errs.push(`${where}: top_k must be 1-50`)
    for (const u of q.expect ?? []) {
      if (!uids.has(u)) errs.push(`${where}: expect names unknown uid ${u}`)
      else if (uids.get(u) !== caller.workspace) errs.push(`${where}: expected ${u} is in ${uids.get(u)}, not the caller's workspace ${caller.workspace}`)
    }
    for (const u of q.must_not_return ?? []) if (!uids.has(u)) errs.push(`${where}: must_not_return names unknown uid ${u}`)
    if ((q.expect ?? []).length === 0 && (q.must_not_return ?? []).length === 0) errs.push(`${where}: needs expect or must_not_return`)
    if (q.note) {
      if (!uids.has(q.note.must_cite)) errs.push(`${where}: note.must_cite names unknown uid ${q.note.must_cite}`)
      const marks = q.note.expect_mark === undefined ? [] : Array.isArray(q.note.expect_mark) ? q.note.expect_mark : [q.note.expect_mark]
      for (const m of marks) if (!MARKS.includes(m)) errs.push(`${where}: note.expect_mark ${m} is not one of ${MARKS.join(', ')}`)
    }
  }
  for (const n of questions.notes ?? []) {
    if (!questions.callers?.[n.caller]) errs.push(`note ${n.file}: unknown caller ${n.caller}`)
    if (typeof spec.notes[n.file] !== 'string') errs.push(`note ${n.file}: text not loaded`)
  }
  return errs
}

// ── Seeded index ────────────────────────────────────────────────────────────

type ReadFile = 'workspace' | 'restricted'

interface Located {
  uid: string
  workspace: string
  file: ReadFile
  source: 'event' | 'segment' | 'call'
  id: number
  card_id: number | null
  occurred_at: string | null
}

interface SeedIndex {
  byUid: Map<string, Located>
  byRef: Map<string, string>
}

const refKey = (ws: string, file: ReadFile, source: Located['source'], id: number) => `${ws}|${file}|${source}|${id}`

function buildIndex(workspaces: string[]): SeedIndex {
  const byUid = new Map<string, Located>()
  const byRef = new Map<string, string>()
  const put = (l: Located) => { byUid.set(l.uid, l); byRef.set(refKey(l.workspace, l.file, l.source, l.id), l.uid) }
  for (const ws of workspaces) {
    for (const file of ['workspace', 'restricted'] as const) {
      const db = openMemoryReader(toMemoryFileRef({ kind: file, workspace: ws }))
      if (!db) continue
      try {
        for (const r of db.prepare('SELECT id, uid, card_id, occurred_at FROM events').all() as Array<{ id: number; uid: string; card_id: number | null; occurred_at: string }>) {
          put({ uid: r.uid, workspace: ws, file, source: 'event', id: r.id, card_id: r.card_id, occurred_at: r.occurred_at })
        }
        for (const r of db.prepare('SELECT id, uid FROM calls').all() as Array<{ id: number; uid: string }>) {
          byRef.set(refKey(ws, file, 'call', r.id), r.uid)
        }
        const segs = db.prepare(
          `SELECT s.id, s.seq, c.uid AS call_uid, c.started_at, s.start_ms FROM call_segments s JOIN calls c ON c.id = s.call_id`,
        ).all() as Array<{ id: number; seq: number; call_uid: string; started_at: string; start_ms: number | null }>
        for (const r of segs) {
          put({
            uid: segmentUid(r.call_uid, r.seq), workspace: ws, file, source: 'segment', id: r.id, card_id: null,
            occurred_at: new Date(Date.parse(r.started_at) + (r.start_ms ?? 0)).toISOString(),
          })
        }
      } finally { db.close() }
    }
  }
  return { byUid, byRef }
}

function hitUid(ws: string, hit: MemoryHit, idx: SeedIndex): string {
  const source = hit.source === 'call_segment' ? 'segment' : 'event'
  return idx.byRef.get(refKey(ws, hit.file, source, hit.id)) ?? `${hit.ref} (not in fixture)`
}

function scopeFor(c: EvalCaller): MemoryScope {
  const cards: MemoryCardGate = c.cards === 'all' ? { kind: 'all' } : { kind: 'own', cardId: c.cards.own }
  return { workspace: c.workspace, cards, restricted: c.restricted }
}

// ── Cite check (eval-local; card 902187 owns the shared one) ────────────────

export interface ParsedCite {
  cards: number[]
  events: Array<{ prefix: '' | 'r' | 'p'; id: number }>
  calls: Array<{ prefix: '' | 'r'; id: number; offsetSec: number | null }>
  /** ISO time of the cite's own `YYYY-MM-DD HH:MMZ`, end of that minute. */
  time: string | null
}

const SRC_RE = /\[src:\s*([^\]]+)\]/g

/** Every `[src: …]` block on a line, parsed (§10 format). Unknown ref types (session, decision, pr) are ignored. */
export function parseCiteBlocks(line: string): ParsedCite[] {
  const out: ParsedCite[] = []
  for (const m of line.matchAll(SRC_RE)) {
    const c: ParsedCite = { cards: [], events: [], calls: [], time: null }
    for (const raw of m[1].split('·')) {
      const piece = raw.trim()
      let x: RegExpExecArray | null
      if ((x = /^card #(\d+)$/i.exec(piece))) c.cards.push(Number(x[1]))
      else if ((x = /^ev ([rp]?)(\d+)$/i.exec(piece))) c.events.push({ prefix: x[1].toLowerCase() as '' | 'r' | 'p', id: Number(x[2]) })
      else if ((x = /^call (r?)(\d+)(?:@(\d{2}):(\d{2}):(\d{2}))?$/i.exec(piece))) {
        c.calls.push({ prefix: x[1].toLowerCase() as '' | 'r', id: Number(x[2]), offsetSec: x[3] ? Number(x[3]) * 3600 + Number(x[4]) * 60 + Number(x[5]) : null })
      } else if ((x = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})Z$/.exec(piece))) c.time = `${x[1]}T${x[2]}:59.999Z`
    }
    out.push(c)
  }
  return out
}

/** Kinds that make an earlier claim about a card possibly stale (§10 "newer"). */
export const NEWER_KINDS = new Set<string>([
  'card.status', 'card.verdict', 'card.pr', 'card.blocked', 'card.deleted', 'card.moved', 'session.end',
  'decision.decided', 'decision.applied', 'decision.withdrawn', 'secret.filled', 'secret.rotation_flagged', 'setting.changed',
])

export interface NoteLineCheck {
  mark: NoteMark
  /** uids of the rows the cites resolved to (fixture uids, or `<file>:<id>` when not in the fixture) */
  cited: string[]
  detail: string | null
  /** For `newer`: the newest later event on the cited card (in the workspace file). */
  newer_event?: { id: number }
}

const CLAIM_RE = /^\s*(?:[-*]|\d+\.)\s+/
const EXPECT_RE = /<!--\s*expect:\s*([a-z]+)\s*-->/i

interface ReaderSet { get(file: ReadFile): Database.Database | null }

function readers(c: EvalCaller): ReaderSet & { close(): void } {
  const open = new Map<ReadFile, Database.Database | null>()
  return {
    get(file) {
      if (file === 'restricted' && !c.restricted) return null
      if (!open.has(file)) open.set(file, openMemoryReader(toMemoryFileRef({ kind: file, workspace: c.workspace })))
      return open.get(file) ?? null
    },
    close() { for (const db of open.values()) db?.close() },
  }
}

/**
 * Mark one note line for one reader. A line that is not a list item is not a claim
 * (returns null). Rules, first match wins: no cite → uncited; a cite that does not
 * resolve in this reader's files, an event outside a worker's own card, a call offset
 * with no segment, or an event cited under a different card → missing; a cited card
 * with a NEWER_KINDS event after the cite → newer; else ok.
 */
export function checkNoteLine(line: string, caller: EvalCaller, idx?: SeedIndex): NoteLineCheck | null {
  if (!CLAIM_RE.test(line)) return null
  const text = line.replace(EXPECT_RE, '')
  const cites = parseCiteBlocks(text)
  if (!cites.length || cites.every(c => !c.events.length && !c.calls.length && !c.cards.length)) return { mark: 'uncited', cited: [], detail: null }
  const r = readers(caller)
  try {
    const cited: string[] = []
    const ownCard = caller.cards === 'all' ? null : caller.cards.own
    for (const c of cites) {
      const cardTimes = new Map<number, string>()
      for (const e of c.events) {
        if (e.prefix === 'p') return { mark: 'missing', cited, detail: `ev p${e.id}: person files are not read here` }
        const file: ReadFile = e.prefix === 'r' ? 'restricted' : 'workspace'
        const db = r.get(file)
        const row = db?.prepare('SELECT id, uid, card_id, occurred_at FROM events WHERE id = ?').get(e.id) as { id: number; uid: string; card_id: number | null; occurred_at: string } | undefined
        if (!row) return { mark: 'missing', cited, detail: `ev ${e.prefix}${e.id} does not resolve for this reader` }
        if (ownCard !== null && row.card_id !== ownCard) return { mark: 'missing', cited, detail: `ev ${e.prefix}${e.id} is not on card #${ownCard}` }
        if (c.cards.length && row.card_id !== null && !c.cards.includes(row.card_id)) {
          return { mark: 'missing', cited, detail: `ev ${e.prefix}${e.id} is about card #${row.card_id}, not ${c.cards.map(n => `#${n}`).join(', ')}` }
        }
        cited.push(idx?.byRef.get(refKey(caller.workspace, file, 'event', row.id)) ?? row.uid)
        if (row.card_id !== null) {
          const prev = cardTimes.get(row.card_id)
          if (!prev || row.occurred_at > prev) cardTimes.set(row.card_id, row.occurred_at)
        }
      }
      for (const k of c.calls) {
        const file: ReadFile = k.prefix === 'r' ? 'restricted' : 'workspace'
        const db = r.get(file)
        const call = db?.prepare('SELECT id, uid FROM calls WHERE id = ?').get(k.id) as { id: number; uid: string } | undefined
        if (!call) return { mark: 'missing', cited, detail: `call ${k.prefix}${k.id} does not resolve for this reader` }
        if (ownCard !== null && !db!.prepare(`SELECT 1 FROM call_links WHERE call_id = ? AND card_id = ? AND action = 'link'`).get(k.id, ownCard)) {
          return { mark: 'missing', cited, detail: `call ${k.prefix}${k.id} is not linked to card #${ownCard}` }
        }
        if (k.offsetSec !== null) {
          const seg = db!.prepare('SELECT seq FROM call_segments WHERE call_id = ? AND CAST(start_ms / 1000 AS INTEGER) = ?').get(k.id, k.offsetSec) as { seq: number } | undefined
          if (!seg) return { mark: 'missing', cited, detail: `call ${k.prefix}${k.id} has no segment at that time` }
          cited.push(segmentUid(call.uid, seg.seq))
        } else {
          cited.push(`call:${call.uid}`)
        }
      }
      const ws = r.get('workspace')
      for (const card of c.cards) {
        const since = cardTimes.get(card) ?? c.time
        if (!since || !ws) continue
        const later = ws.prepare(
          `SELECT id, kind, occurred_at FROM events WHERE card_id = ? AND occurred_at > ? AND kind IN (${[...NEWER_KINDS].map(() => '?').join(',')})
            ORDER BY occurred_at DESC, id DESC LIMIT 1`,
        ).get(card, since, ...NEWER_KINDS) as { id: number; kind: string; occurred_at: string } | undefined
        if (later) return { mark: 'newer', cited, detail: `card #${card} has ${later.kind} at ${citeTime(later.occurred_at)}`, newer_event: { id: later.id } }
      }
    }
    return { mark: 'ok', cited, detail: null }
  } finally { r.close() }
}

/** Fill `{{ev:<uid>}}` / `{{call:<uid>}}` on claim lines with the seeded ids of the reader's workspace. */
export function renderNote(text: string, workspace: string, idx: SeedIndex, callIds: Map<string, { file: ReadFile; id: number }>): string {
  const fill = (line: string) => line
    .replace(/\{\{ev:([^}]+)\}\}/g, (_, uid: string) => {
      const l = idx.byUid.get(uid)
      if (!l || l.source !== 'event' || l.workspace !== workspace) throw new Error(`note placeholder {{ev:${uid}}}: no such event in ${workspace}`)
      return `ev ${l.file === 'restricted' ? 'r' : ''}${l.id}`
    })
    .replace(/\{\{call:([^}]+)\}\}/g, (_, uid: string) => {
      const c = callIds.get(`${workspace}|${uid}`)
      if (!c) throw new Error(`note placeholder {{call:${uid}}}: no such call in ${workspace}`)
      return `call ${c.file === 'restricted' ? 'r' : ''}${c.id}`
    })
  return text.split('\n').map(line => (CLAIM_RE.test(line) ? fill(line) : line)).join('\n')
}

// ── Run ─────────────────────────────────────────────────────────────────────

export interface QuestionResult {
  id: string
  question: string
  caller: string
  workspace: string
  q: string
  top_k: number
  passed: boolean
  /** expected uid → 1-based rank in the hits, or null when it was not in the top_k */
  ranks: Record<string, number | null>
  missed: string[]
  leaks: string[]
  top_hits: string[]
  error: string | null
  note: null | {
    passed: boolean
    line: string
    mark: NoteMark
    cited: string[]
    must_cite: string
    detail: string | null
    expected_marks: NoteMark[]
    /** The draft written from the top hit, and its mark, before a `newer` lead was followed. */
    first_line: string
    first_mark: NoteMark
    followed_newer: boolean
  }
}

export interface NoteLineResult { file: string; line_no: number; expected: NoteMark | null; got: NoteMark; detail: string | null; passed: boolean; text: string }

export interface RecallEvalResult {
  passed: boolean
  questions: QuestionResult[]
  notes: NoteLineResult[]
  summary: {
    questions: number
    questions_passed: number
    expected: number
    found_in_top_k: number
    recall_at_k: number
    mrr: number
    leaks: number
    notes_checked: number
    /** Regenerated notes whose first draft (from the top hit) was already stale (`newer`). */
    notes_first_draft_stale: number
    note_lines_passed: number
    note_lines: number
    redactions_on_seed: number
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function seed(fx: FixtureLog): { redactions: number; callIds: Map<string, { file: ReadFile; id: number }> } {
  let redactions = 0
  const callIds = new Map<string, { file: ReadFile; id: number }>()
  for (const [ws, w] of Object.entries(fx.workspaces)) {
    if (w.events?.length) appendEvents(ws, w.events)
    for (const c of w.calls ?? []) {
      const r = appendCall(ws, c)
      callIds.set(`${ws}|${c.uid}`, { file: r.file.kind === 'restricted' ? 'restricted' : 'workspace', id: r.call_id })
    }
    for (const file of ['workspace', 'restricted'] as const) {
      const db = openMemoryReader(toMemoryFileRef({ kind: file, workspace: ws }))
      if (!db) continue
      try { redactions += (db.prepare('SELECT COALESCE(SUM(redactions), 0) AS n FROM events').get() as { n: number }).n } finally { db.close() }
    }
  }
  return { redactions, callIds }
}

function noteLine(row: { occurred_at: string; title: string; cite: string }): string {
  return `- ${citeTime(row.occurred_at)}: ${row.title}. ${row.cite}`
}

function regenerateNote(q: EvalQuestion, caller: EvalCaller, scope: MemoryScope, hits: MemoryHit[], idx: SeedIndex): NonNullable<QuestionResult['note']> {
  const spec = q.note!
  const expected: NoteMark[] = spec.expect_mark === undefined ? ['ok', 'newer'] : Array.isArray(spec.expect_mark) ? spec.expect_mark : [spec.expect_mark]
  const fail = (detail: string): NonNullable<QuestionResult['note']> => ({
    passed: false, line: '', mark: 'uncited', cited: [], must_cite: spec.must_cite, detail, expected_marks: expected,
    first_line: '', first_mark: 'uncited', followed_newer: false,
  })
  let top: MemoryHit | undefined
  try {
    top = spec.q ? searchMemory(scope, { q: spec.q, kinds: q.kinds, company: q.company, limit: 1 }).hits[0] : hits[0]
  } catch (err) {
    return fail(`search failed: ${errText(err)}`)
  }
  if (!top) return fail('no hit to write a note from')
  const firstLine = noteLine(top)
  const first = checkNoteLine(firstLine, caller, idx)!
  let line = firstLine
  let chk = first
  let followed = false
  if (first.mark === 'newer' && first.newer_event && spec.follow_newer !== false) {
    try {
      const ev = readMemoryEvent(scope, first.newer_event.id).event
      line = noteLine(ev)
      chk = checkNoteLine(line, caller, idx)!
      followed = true
    } catch (err) {
      return { ...fail(`could not read the newer event: ${errText(err)}`), first_line: firstLine, first_mark: first.mark }
    }
  }
  return {
    passed: chk.cited.includes(spec.must_cite) && expected.includes(chk.mark),
    line, mark: chk.mark, cited: chk.cited, must_cite: spec.must_cite, detail: chk.detail, expected_marks: expected,
    first_line: firstLine, first_mark: first.mark, followed_newer: followed,
  }
}

/**
 * Seed the fixture into `memoryDir` (which must be empty or missing) and run every
 * question and note check. Restores `CC_MEMORY_DIR` afterwards.
 */
export function runRecallEval(spec: RecallEvalSpec, opts: { memoryDir: string }): RecallEvalResult {
  const errs = validateRecallEvalSpec(spec)
  if (errs.length) throw new Error(`memory recall eval spec is invalid:\n  ${errs.join('\n  ')}`)
  if (fs.existsSync(opts.memoryDir) && fs.readdirSync(opts.memoryDir).length) {
    throw new Error(`memory recall eval: ${opts.memoryDir} is not empty; the eval only runs in a throwaway folder`)
  }
  const prevDir = process.env.CC_MEMORY_DIR
  process.env.CC_MEMORY_DIR = opts.memoryDir
  try {
    closeMemoryStore()
    const { redactions, callIds } = seed(spec.fixture)
    const idx = buildIndex(Object.keys(spec.fixture.workspaces))
    const callers = spec.questions.callers

    const questions: QuestionResult[] = spec.questions.questions.map(q => {
      const caller = callers[q.caller]
      const scope = scopeFor(caller)
      const topK = q.top_k ?? DEFAULT_TOP_K
      const base: QuestionResult = {
        id: q.id, question: q.question, caller: q.caller, workspace: caller.workspace, q: q.q, top_k: topK, passed: false,
        ranks: {}, missed: [...q.expect], leaks: [], top_hits: [], error: null, note: null,
      }
      let hits: MemoryHit[]
      try {
        hits = searchMemory(scope, { q: q.q, kinds: q.kinds, company: q.company, card: q.card, limit: LEAK_SCAN_LIMIT }).hits
      } catch (err) {
        return { ...base, error: `search failed: ${errText(err)}` }
      }
      const uids = hits.map(h => hitUid(caller.workspace, h, idx))
      const ranks: Record<string, number | null> = {}
      for (const u of q.expect) {
        const i = uids.indexOf(u)
        ranks[u] = i >= 0 && i < topK ? i + 1 : null
      }
      const missed = q.expect.filter(u => ranks[u] === null)
      const leaks = (q.must_not_return ?? []).filter(u => uids.includes(u))

      let note: QuestionResult['note'] = null
      if (q.note) note = regenerateNote(q, caller, scope, hits, idx)
      return {
        ...base, ranks, missed, leaks, top_hits: uids.slice(0, Math.max(topK, 3)), note,
        passed: missed.length === 0 && leaks.length === 0 && (note ? note.passed : true),
      }
    })

    const notes: NoteLineResult[] = []
    for (const n of spec.questions.notes ?? []) {
      const caller = callers[n.caller]
      const rendered = renderNote(spec.notes[n.file], caller.workspace, idx, callIds)
      rendered.split('\n').forEach((text, i) => {
        const chk = checkNoteLine(text, caller, idx)
        if (!chk) return
        const m = EXPECT_RE.exec(text)
        const expected = m ? (m[1].toLowerCase() as NoteMark) : null
        notes.push({
          file: n.file, line_no: i + 1, expected, got: chk.mark, detail: chk.detail, text: text.replace(EXPECT_RE, '').trim(),
          passed: expected === null || expected === chk.mark,
        })
      })
    }

    const expectedTotal = questions.reduce((a, q) => a + Object.keys(q.ranks).length, 0)
    const found = questions.reduce((a, q) => a + Object.values(q.ranks).filter(r => r !== null).length, 0)
    const withExpect = questions.filter(q => Object.keys(q.ranks).length > 0)
    const mrr = withExpect.length
      ? withExpect.reduce((a, q) => {
        const best = Math.min(...Object.values(q.ranks).map(r => (r === null ? Infinity : r)))
        return a + (Number.isFinite(best) ? 1 / best : 0)
      }, 0) / withExpect.length
      : 1
    const leaks = questions.reduce((a, q) => a + q.leaks.length, 0)
    const notesChecked = questions.filter(q => q.note).length
    const summary = {
      questions: questions.length,
      questions_passed: questions.filter(q => q.passed).length,
      expected: expectedTotal,
      found_in_top_k: found,
      recall_at_k: expectedTotal ? found / expectedTotal : 1,
      mrr,
      leaks,
      notes_checked: notesChecked,
      notes_first_draft_stale: questions.filter(q => q.note?.first_mark === 'newer').length,
      note_lines: notes.length,
      note_lines_passed: notes.filter(n => n.passed).length,
      redactions_on_seed: redactions,
    }
    return {
      passed: summary.questions_passed === summary.questions && summary.note_lines_passed === summary.note_lines,
      questions, notes, summary,
    }
  } finally {
    closeMemoryStore()
    if (prevDir === undefined) delete process.env.CC_MEMORY_DIR
    else process.env.CC_MEMORY_DIR = prevDir
  }
}

// ── Report ──────────────────────────────────────────────────────────────────

const pct = (x: number) => `${(x * 100).toFixed(1)}%`

/** Markdown report: summary, one row per question, one row per note line. Contains fixture text only. */
export function renderRecallEvalReport(r: RecallEvalResult): string {
  const s = r.summary
  const out: string[] = [
    `# Memory recall eval — ${r.passed ? 'PASS' : 'FAIL'}`,
    '',
    `| measure | value |`,
    `|---|---|`,
    `| questions passed | ${s.questions_passed}/${s.questions} |`,
    `| expected sources found in top k | ${s.found_in_top_k}/${s.expected} (${pct(s.recall_at_k)}) |`,
    `| mean reciprocal rank | ${s.mrr.toFixed(3)} |`,
    `| wall leaks (must-not-return rows returned) | ${s.leaks} |`,
    `| regenerated notes citing their source | ${r.questions.filter(q => q.note?.passed).length}/${s.notes_checked} |`,
    `| …of which the first draft (top hit) was already stale | ${s.notes_first_draft_stale}/${s.notes_checked} |`,
    `| derived-note lines with the expected mark | ${s.note_lines_passed}/${s.note_lines} |`,
    '',
    '## Questions',
    '',
    '| | id | caller | q | ranks | missed | leaks | note |',
    '|---|---|---|---|---|---|---|---|',
  ]
  for (const q of r.questions) {
    const ranks = Object.entries(q.ranks).map(([u, k]) => `${u}=${k ?? '–'}`).join(', ') || '–'
    const note = q.note ? `${q.note.passed ? 'ok' : 'FAIL'} (${q.note.followed_newer ? `${q.note.first_mark} → ` : ''}${q.note.mark})` : ''
    out.push(`| ${q.passed ? '✓' : '✗'} | ${q.id} | ${q.caller} | \`${q.q}\` | ${ranks} | ${q.missed.join(', ') || ''} | ${q.leaks.join(', ') || ''}${q.error ? ` ${q.error}` : ''} | ${note} |`)
  }
  if (r.notes.length) {
    out.push('', '## Derived-note lines', '', '| | file:line | expected | got | detail |', '|---|---|---|---|---|')
    for (const n of r.notes) out.push(`| ${n.passed ? '✓' : '✗'} | ${n.file}:${n.line_no} | ${n.expected ?? '–'} | ${n.got} | ${n.detail ?? ''} |`)
  }
  return out.join('\n') + '\n'
}
