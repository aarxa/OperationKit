/**
 * The index layer over the event log (obj 902186, docs/design/EVENT-LOG-MEMORY.md §9).
 *
 * Two DERIVED structures inside each workspace (and restricted) memory file:
 *
 *   entity_refs  pointers from a person, company, decision, rule, card or PR to
 *                the event (or call segment) that names it. `entities` is a view
 *                over it (one row per entity: label, count, first/last seen).
 *   digests      short summaries of one session, card, call or UTC day. Every
 *                sentence ends with a `[src: …]` cite (shared/memory-cite.ts) and
 *                `cites` lists the event / segment ids it used.
 *
 * Rules this module keeps:
 *   - **The log is the source of truth.** Everything here is computed from
 *     `events`, `calls`, `call_segments` and `call_links`, deterministically (no
 *     model call). `rebuildIndex` drops it and computes it again; `checkIndex`
 *     recomputes it in memory and lists every difference; `reconcileIndex`
 *     rebuilds when there is one. Dropping the index loses nothing.
 *   - **Never writes the log.** It reads the log tables and writes only
 *     `entity_refs`, `digests` and `index_cursors`, through `withIndexWriter`
 *     (memory-log-writer.guard.test.ts enforces both).
 *   - **One file, one workspace.** Every call names ONE memory file; the handle
 *     can only see that file's rows, so an index rebuild of workspace A can
 *     never read an event of workspace B. Person (chat) files are not indexed.
 *   - **Light.** Pointers and ≤ 600-char summaries, never copied prose.
 *
 * Digests are NOT appended to the log as `digest.*` events: the log would then
 * hold derived text, and a rebuild could not tell its own output from a source.
 * They are read from `digests` (index-read.ts, `/api/memory/digests`, SQL).
 *
 * Incremental refresh (`refreshIndex`, the ingest tick when
 * `settings.memory_index_enabled='1'`) reads events after its cursor, adds their
 * pointers and recomputes the digests of the sessions / cards / calls / days
 * they touched. It falls back to a full rebuild when the extractor version
 * changed, a purge was recorded, or the log is behind the cursor (a restored
 * file): in each case the old index may point at rows that are gone.
 */
import type Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import {
  type MemoryDigestCite,
  type MemoryDigestScope,
  type MemoryEntityKind,
  type MemoryEntityRole,
  type MemoryFileRef,
} from '../../../../shared/memory-log.js'
import { formatCite, type CiteRef } from '../../../../shared/memory-cite.js'
import { readSetting } from '../../lib/install-defaults.js'
import { memoryDir, toMemoryFileRef, withIndexWriter, withMemoryReader } from './store.js'
import { ruleSubjectKey } from './rules.js'

/** Bump when extraction or digest wording changes: every file is then rebuilt once. */
export const INDEX_VERSION = 1
export const DIGEST_MAX_CHARS = 600
/** Events read per incremental batch (the tick); a rebuild reads everything in one transaction. */
export const INDEX_BATCH = 5_000

export const MEMORY_INDEX_SETTING = 'memory_index_enabled'

/** Off unless `settings.memory_index_enabled='1'` (env `CC_MEMORY_INDEX_ENABLED` wins). Read at point of use. */
export function memoryIndexEnabled(): boolean {
  const env = process.env.CC_MEMORY_INDEX_ENABLED
  if (env !== undefined && env !== '') return env === '1' || env.toLowerCase() === 'true'
  return readSetting(MEMORY_INDEX_SETTING) === '1'
}

type IndexFileKind = 'workspace' | 'restricted'

function indexRef(target: string | MemoryFileRef): MemoryFileRef & { kind: IndexFileKind } {
  const ref = toMemoryFileRef(target)
  if (ref.kind === 'person') throw new Error('memory-index: person (chat) files are not indexed')
  return ref as MemoryFileRef & { kind: IndexFileKind }
}

// ── Rows read from the log ──────────────────────────────────────────────────

interface EvRow {
  id: number; uid: string; occurred_at: string; kind: string; actor_type: string; actor: string | null
  card_id: number | null; session_id: string | null; call_id: number | null; decision_id: number | null
  title: string; body: string; meta: string; supersedes: number | null
}

interface CallRow {
  id: number; uid: string; title: string; started_at: string; ended_at: string | null; meeting_type: string
  company: string | null; company_key: string | null; attendees: string
}

interface SegRow { id: number; call_id: number; seq: number; speaker: string | null; speaker_label: string | null; start_ms: number | null; text: string }
interface LinkRow { id: number; call_id: number; action: string; card_id: number | null; value: string | null; at: string }

const EV_COLS = 'id, uid, occurred_at, kind, actor_type, actor, card_id, session_id, call_id, decision_id, title, body, meta, supersedes'

function metaOf(row: { meta: string }): Record<string, unknown> {
  try {
    const v = JSON.parse(row.meta || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  } catch { return {} }
}

const s = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const posInt = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}

// ── Entity extraction (deterministic, no model) ─────────────────────────────

export interface EntityRef {
  entity_kind: MemoryEntityKind
  entity_key: string
  event_id: number
  segment_id: number
  call_id: number | null
  at: string
  role: MemoryEntityRole
  label: string | null
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** A person key: lowercased email, `user:<id>`, or `name:<lowercased, single-spaced name>`. Null when empty. */
export function personKey(raw: string | null | undefined): string | null {
  const v = (raw ?? '').normalize('NFKC').trim()
  if (!v) return null
  if (EMAIL_RE.test(v)) return v.toLowerCase()
  const user = /^user:(\d{1,12})$/i.exec(v)
  if (user) return `user:${Number(user[1])}`
  const name = v.toLowerCase().replace(/\s+/g, ' ').slice(0, 120)
  return name ? `name:${name}` : null
}

/** A company key: lowercased, trimmed (company_key is already a domain or slug). */
export function companyKey(raw: string | null | undefined): string | null {
  const v = (raw ?? '').normalize('NFKC').trim().toLowerCase().slice(0, 200)
  return v || null
}

/** `#123` card mentions. Not `PR #123` / `pull request #123` / `issue #123`, not inside a word, URL or entity. */
const CARD_MENTION_RE = /(?<!\b(?:pr|pull request|issue|pull)\s*)(?<![\w&#/])#(\d{1,12})\b/gi
/** `PR 12`, `PR #12`, `pull request #12`, `/pull/12`. */
const PR_MENTION_RE = /\b(?:pr|pull request)\s*#?\s*(\d{1,7})\b|\/pull\/(\d{1,7})\b/gi

export function cardMentions(text: string): number[] {
  const out = new Set<number>()
  for (const m of text.matchAll(CARD_MENTION_RE)) {
    const n = posInt(m[1])
    if (n) out.add(n)
  }
  return [...out]
}

export function prMentions(text: string): number[] {
  const out = new Set<number>()
  for (const m of text.matchAll(PR_MENTION_RE)) {
    const n = posInt(m[1] ?? m[2])
    if (n) out.add(n)
  }
  return [...out]
}

const clipLabel = (v: string | null | undefined, n = 160): string | null => {
  const t = (v ?? '').replace(/\s+/g, ' ').trim()
  return t ? (t.length > n ? `${t.slice(0, n - 1)}…` : t) : null
}

/**
 * Pointers one event carries. `ruleSubjectOf` resolves the subject of a rule a
 * `rule.retired` row ends (a retire may carry no text of its own).
 */
export function extractEventRefs(ev: EvRow, ruleSubjectOf: (eventId: number | null, uid: string | null) => string | null): EntityRef[] {
  const meta = metaOf(ev)
  const out: EntityRef[] = []
  const add = (entity_kind: MemoryEntityKind, key: string | null, role: MemoryEntityRole, label: string | null = null) => {
    if (!key) return
    out.push({ entity_kind, entity_key: key, event_id: ev.id, segment_id: 0, call_id: ev.call_id, at: ev.occurred_at, role, label })
  }
  if (ev.card_id) add('card', String(ev.card_id), 'subject', clipLabel(s(meta.title_snapshot)))
  if (ev.decision_id) add('decision', String(ev.decision_id), 'subject', ev.kind === 'decision.raised' ? clipLabel(ev.title) : null)
  if (ev.actor_type === 'person') add('person', personKey(ev.actor), 'actor', clipLabel(ev.actor, 80))
  if (ev.kind === 'rule.set' || ev.kind === 'rule.retired') {
    const subject = s(meta.subject) ?? ruleSubjectOf(ev.supersedes, s(meta.supersedes_uid))
    add('rule', subject, 'subject', ev.kind === 'rule.set' ? clipLabel(ev.body || ev.title) : null)
  }
  const prMeta = posInt(meta.pr_number)
  if (prMeta) add('pr', String(prMeta), 'subject', s(meta.pr_url))
  const text = `${ev.title}\n${ev.body}`
  for (const n of cardMentions(text)) add('card', String(n), 'mention')
  for (const n of prMentions(text)) add('pr', String(n), 'mention')
  return dedupeRefs(out)
}

interface Attendee { name?: string; email?: string; side?: string; speaker_labels?: string[] }

function attendeesOf(call: CallRow): Attendee[] {
  try {
    const v = JSON.parse(call.attendees || '[]')
    return Array.isArray(v) ? v.filter(a => a && typeof a === 'object') as Attendee[] : []
  } catch { return [] }
}

/** The call's company after any `recompany` link (latest wins), else the ingest value. */
function effectiveCompany(call: CallRow, links: LinkRow[]): { key: string | null; label: string | null } {
  const re = links.filter(l => l.call_id === call.id && l.action === 'recompany').sort((a, b) => a.id - b.id).pop()
  if (re) return { key: companyKey(re.value), label: s(re.value) }
  return { key: companyKey(call.company_key), label: s(call.company) ?? s(call.company_key) }
}

const segAt = (call: CallRow, seg: SegRow): string => {
  const t = Date.parse(call.started_at) + (seg.start_ms ?? 0)
  return Number.isNaN(t) ? call.started_at : new Date(t).toISOString()
}

/**
 * Pointers a call carries: its company and attendees (on the `call.recorded` event) and each
 * speaker turn. Recomputed whole whenever the call gains a segment or a link (CALL_REF_ROLES).
 */
export function extractCallRefs(call: CallRow, headerEventId: number | null, segments: SegRow[], links: LinkRow[]): EntityRef[] {
  const out: EntityRef[] = []
  const attendees = attendeesOf(call)
  if (headerEventId) {
    // The company after any correction (a `recompany` link): the log's latest word on it.
    const co = effectiveCompany(call, links)
    if (co.key) out.push({ entity_kind: 'company', entity_key: co.key, event_id: headerEventId, segment_id: 0, call_id: call.id, at: call.started_at, role: 'subject', label: co.label })
    for (const a of attendees) {
      const key = personKey(a.email) ?? personKey(a.name)
      if (key) out.push({ entity_kind: 'person', entity_key: key, event_id: headerEventId, segment_id: 0, call_id: call.id, at: call.started_at, role: 'attendee', label: clipLabel(a.name ?? a.email ?? null, 80) })
    }
  }
  for (const seg of segments) {
    const label = seg.speaker ?? seg.speaker_label
    if (!label) continue
    const lower = label.trim().toLowerCase()
    const match = attendees.find(a =>
      (a.name && a.name.trim().toLowerCase() === lower) ||
      (Array.isArray(a.speaker_labels) && a.speaker_labels.some(l => typeof l === 'string' && l.trim().toLowerCase() === (seg.speaker_label ?? '').trim().toLowerCase() && l.trim() !== '')))
    const key = (match && (personKey(match.email) ?? personKey(match.name))) ?? personKey(seg.speaker) ?? personKey(seg.speaker_label)
    if (key) out.push({ entity_kind: 'person', entity_key: key, event_id: 0, segment_id: seg.id, call_id: call.id, at: segAt(call, seg), role: 'speaker', label: clipLabel(match?.name ?? seg.speaker ?? seg.speaker_label, 80) })
  }
  return dedupeRefs(out)
}

/** The pointers extractCallRefs owns: replaced as a set when a call is re-read. */
const CALL_REF_SQL = `call_id = ? AND ((entity_kind = 'company' AND role = 'subject') OR (entity_kind = 'person' AND role IN ('attendee','speaker')))`

const isCallRef = (r: EntityRef) => (r.entity_kind === 'company' && r.role === 'subject') || (r.entity_kind === 'person' && (r.role === 'attendee' || r.role === 'speaker'))

const refKey = (r: Pick<EntityRef, 'entity_kind' | 'entity_key' | 'event_id' | 'segment_id'>) => `${r.entity_kind}\u0000${r.entity_key}\u0000${r.event_id}\u0000${r.segment_id}`

/** One pointer per (kind, key, event, segment); the first wins (a `subject` is listed before a `mention`). */
function dedupeRefs(refs: EntityRef[]): EntityRef[] {
  const seen = new Set<string>()
  return refs.filter(r => {
    const k = refKey(r)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

// ── Digest text ─────────────────────────────────────────────────────────────

export interface DigestRecord {
  scope: MemoryDigestScope
  scope_key: string
  summary: string
  cites: MemoryDigestCite[]
  through_event_id: number
}

/** Plain one-line text for a digest sentence: no newlines and no text that could pass for a cite. */
function clean(v: string | null | undefined, max: number): string {
  let t = (v ?? '').replace(/\[src:/gi, '(src:').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (t.length > max) t = `${t.slice(0, max - 1).trimEnd()}…`
  return t
}

const firstLine = (v: string | null | undefined): string => (v ?? '').split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? ''
const day = (iso: string) => iso.slice(0, 10)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** Builds a ≤ 600-char summary where every sentence ends with its cite. */
class DigestText {
  private sentences: string[] = []
  private len = 0
  readonly cites: MemoryDigestCite[] = []
  private citeSeen = new Set<string>()
  constructor(private file: IndexFileKind) {}

  evRef(id: number): CiteRef { return { kind: 'event', file: this.file, id } }
  callRef(id: number, offsetMs: number | null = null): CiteRef { return { kind: 'call', file: this.file, id, offset_ms: offsetMs } }

  /**
   * Add one sentence. `text` must not end with punctuation of its own beyond a
   * period. `used` are the event / segment ids the sentence rests on. Returns
   * false (and adds nothing) when it no longer fits.
   */
  add(text: string, refs: CiteRef[], time: string | null, used: MemoryDigestCite[]): boolean {
    const t = clean(text, 400).replace(/[.\s]+$/, '')
    if (!t || refs.length === 0) return false
    const sentence = `${t}. ${formatCite(refs, time)}`
    const extra = (this.sentences.length ? 1 : 0) + sentence.length
    if (this.len + extra > DIGEST_MAX_CHARS) return false
    this.sentences.push(sentence)
    this.len += extra
    for (const c of used) {
      const k = `${c.kind}:${c.id}`
      if (!this.citeSeen.has(k)) { this.citeSeen.add(k); this.cites.push(c) }
    }
    return true
  }

  get empty(): boolean { return this.sentences.length === 0 }
  get text(): string { return this.sentences.join(' ') }
}

const evCite = (id: number): MemoryDigestCite => ({ kind: 'event', id })
const segCite = (id: number): MemoryDigestCite => ({ kind: 'segment', id })

function hms(ms: number | null): string {
  const sec = Math.max(0, Math.floor((ms ?? 0) / 1000))
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60)
  return h ? `${h} h ${m} min` : m ? `${m} min` : `${sec} s`
}

// ── Digests (read the log, deterministic) ───────────────────────────────────

function sessionDigest(db: Database.Database, file: IndexFileKind, sid: string): DigestRecord | null {
  const evs = db.prepare(`SELECT ${EV_COLS} FROM events WHERE session_id = ? ORDER BY occurred_at, id`).all(sid) as EvRow[]
  const end = [...evs].reverse().find(e => e.kind === 'session.end')
  if (!end) return null
  const d = new DigestText(file)
  const card = evs.find(e => e.card_id)?.card_id ?? null
  const prompt = evs.find(e => e.kind === 'session.prompt')
  const start = prompt ?? evs.find(e => e.kind === 'session.start') ?? evs[0]
  const cardRef: CiteRef[] = card ? [{ kind: 'card', id: card }] : []
  const brief = prompt ? clean(firstLine(prompt.body) || prompt.title, 160) : ''
  d.add(`Session ${clean(sid, 80)}${card ? ` on card #${card}` : ''}${brief ? `: ${brief}` : ' started'}`,
    [...cardRef, { kind: 'session', id: sid }, d.evRef(start.id)], start.occurred_at, [evCite(start.id)])

  const em = metaOf(end)
  const tools = new Map<string, number>()
  for (const e of evs) {
    if (e.kind !== 'session.tool_call') continue
    const name = s(metaOf(e).tool) ?? 'tool'
    tools.set(name, (tools.get(name) ?? 0) + 1)
  }
  const toolText = [...tools.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4).map(([n, c]) => `${clean(n, 30)} ×${c}`).join(', ')
  const turns = posInt(em.num_turns)
  d.add(`Ended ${em.is_error === true ? 'with an error' : 'normally'}${turns ? ` after ${plural(turns, 'turn')}` : ''}${toolText ? `; tools: ${toolText}` : ''}`,
    [d.evRef(end.id)], end.occurred_at, [evCite(end.id)])

  if (card) {
    const prs = db.prepare(`SELECT ${EV_COLS} FROM events WHERE card_id = ? AND kind = 'card.pr' AND occurred_at >= ? AND occurred_at <= ? ORDER BY occurred_at, id`)
      .all(card, evs[0].occurred_at, end.occurred_at) as EvRow[]
    for (const pr of prs.slice(-1)) {
      const n = posInt(metaOf(pr).pr_number)
      d.add(`PR${n ? ` #${n}` : ''} ${clean(s(metaOf(pr).to) ?? 'linked', 30)}`, [d.evRef(pr.id), ...(n ? [{ kind: 'pr', number: n } as CiteRef] : [])], pr.occurred_at, [evCite(pr.id)])
    }
  }
  if (end.body.trim()) d.add(`Summary: ${clean(end.body, 220)}`, [d.evRef(end.id)], end.occurred_at, [evCite(end.id)])
  return { scope: 'session', scope_key: sid, summary: d.text, cites: d.cites, through_event_id: Math.max(...evs.map(e => e.id)) }
}

const CARD_DIGEST_KINDS = `kind LIKE 'card.%' OR kind IN ('session.start','session.end','call.linked') OR kind LIKE 'decision.%'`

function cardDigest(db: Database.Database, file: IndexFileKind, cardId: number): DigestRecord | null {
  const through = (db.prepare('SELECT MAX(id) AS m FROM events WHERE card_id = ?').get(cardId) as { m: number | null }).m
  if (!through) return null
  const evs = db.prepare(`SELECT ${EV_COLS} FROM events WHERE card_id = ? AND (${CARD_DIGEST_KINDS}) ORDER BY occurred_at, id`).all(cardId) as EvRow[]
  const first = evs[0] ?? db.prepare(`SELECT ${EV_COLS} FROM events WHERE card_id = ? ORDER BY occurred_at, id LIMIT 1`).get(cardId) as EvRow
  const d = new DigestText(file)
  const card: CiteRef = { kind: 'card', id: cardId }
  const last = (kind: string) => [...evs].reverse().find(e => e.kind === kind)
  const titled = [...evs].reverse().find(e => s(metaOf(e).title_snapshot))
  const title = titled ? clean(s(metaOf(titled).title_snapshot), 120) : ''
  d.add(`Card #${cardId}${title ? `: ${title}` : ''}`, [card, d.evRef((titled ?? first).id)], (titled ?? first).occurred_at, [evCite((titled ?? first).id)])

  const st = last('card.status')
  if (st) d.add(`Status ${clean(s(metaOf(st).to) ?? '?', 30)} since ${day(st.occurred_at)}`, [card, d.evRef(st.id)], st.occurred_at, [evCite(st.id)])
  const pr = last('card.pr')
  if (pr) {
    const n = posInt(metaOf(pr).pr_number)
    d.add(`PR${n ? ` #${n}` : ''} ${clean(s(metaOf(pr).to) ?? 'linked', 30)}`, [card, d.evRef(pr.id), ...(n ? [{ kind: 'pr', number: n } as CiteRef] : [])], pr.occurred_at, [evCite(pr.id)])
  }
  const verdict = last('card.verdict')
  if (verdict) d.add(`AI review: ${clean(s(metaOf(verdict).to) ?? '?', 30)}`, [card, d.evRef(verdict.id)], verdict.occurred_at, [evCite(verdict.id)])

  const ends = evs.filter(e => e.kind === 'session.end')
  const lastEnd = ends[ends.length - 1]
  if (lastEnd) {
    const err = metaOf(lastEnd).is_error === true
    const summary = clean(lastEnd.body, 140)
    d.add(`${plural(ends.length, 'session')} ended; the last${err ? ' with an error' : ''}${summary ? `: ${summary}` : ''}`,
      [card, ...(lastEnd.session_id ? [{ kind: 'session', id: lastEnd.session_id } as CiteRef] : []), d.evRef(lastEnd.id)], lastEnd.occurred_at, [evCite(lastEnd.id)])
  }

  const decisions = new Map<number, EvRow[]>()
  for (const e of evs) if (e.decision_id && e.kind.startsWith('decision.')) decisions.set(e.decision_id, [...(decisions.get(e.decision_id) ?? []), e])
  for (const [id, rows] of [...decisions.entries()].slice(-2)) {
    const raised = rows.find(r => r.kind === 'decision.raised')
    const decided = [...rows].reverse().find(r => r.kind === 'decision.decided')
    const withdrawn = [...rows].reverse().find(r => r.kind === 'decision.withdrawn')
    const lastRow = decided ?? withdrawn ?? rows[rows.length - 1]
    const state = decided ? `chose ${clean(s(metaOf(decided).chosen_label) ?? s(metaOf(decided).chosen) ?? '?', 60)}` : withdrawn ? 'withdrawn' : 'open'
    d.add(`Decision ${id}${raised ? `: ${clean(raised.title, 90)}` : ''} (${state})`,
      [card, { kind: 'decision', id }, d.evRef(lastRow.id)], lastRow.occurred_at, [...(raised ? [evCite(raised.id)] : []), evCite(lastRow.id)])
  }

  const linked = evs.filter(e => e.kind === 'call.linked' && e.call_id)
  for (const l of linked.slice(-2)) d.add(`Linked call ${l.call_id}`, [card, d.callRef(l.call_id as number), d.evRef(l.id)], l.occurred_at, [evCite(l.id)])
  return { scope: 'card', scope_key: String(cardId), summary: d.text, cites: d.cites, through_event_id: through }
}

/** Words that mark a turn worth quoting in a call digest (agreements, next steps). */
const KEY_TURN_RE = /\b(agree[sd]?|agreement|next steps?|action items?|follow[- ]?up|will send|deadline|decid(?:e|ed)|sign(?:ed)? off|by (?:monday|tuesday|wednesday|thursday|friday|next week))\b/i

function callDigest(db: Database.Database, file: IndexFileKind, callId: number): DigestRecord | null {
  const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(callId) as CallRow | undefined
  if (!call) return null
  const header = db.prepare(`SELECT ${EV_COLS} FROM events WHERE uid = ?`).get(`call:${call.uid}`) as EvRow | undefined
  const through = (db.prepare('SELECT MAX(id) AS m FROM events WHERE call_id = ?').get(callId) as { m: number | null }).m ?? 0
  const segs = db.prepare('SELECT id, call_id, seq, speaker, speaker_label, start_ms, text FROM call_segments WHERE call_id = ? ORDER BY seq').all(callId) as SegRow[]
  const links = db.prepare('SELECT id, call_id, action, card_id, value, at FROM call_links WHERE call_id = ? ORDER BY id').all(callId) as LinkRow[]
  const d = new DigestText(file)
  const head: CiteRef[] = [d.callRef(callId), ...(header ? [d.evRef(header.id)] : [])]
  const headCite = header ? [evCite(header.id)] : []
  const retype = links.filter(l => l.action === 'retype').pop()
  const type = clean(s(retype?.value) ?? call.meeting_type, 20)
  const co = effectiveCompany(call, links)
  d.add(`${clean(call.title, 120) || 'Call'} on ${day(call.started_at)}: ${type} call${co.label ? ` with ${clean(co.label, 60)}` : ''}`, head, call.started_at, headCite)

  const names = new Set<string>()
  for (const a of attendeesOf(call)) { const n = clean(a.name ?? a.email ?? '', 40); if (n) names.add(n) }
  for (const seg of segs) { const n = clean(seg.speaker ?? '', 40); if (n) names.add(n) }
  const list = [...names]
  if (list.length) d.add(`People: ${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`, head, call.started_at, headCite)

  if (segs.length) {
    const count = new Map<string, number>()
    for (const seg of segs) { const n = seg.speaker ?? seg.speaker_label; if (n) count.set(n, (count.get(n) ?? 0) + 1) }
    const top = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
    const lastMs = segs.reduce((m, seg) => Math.max(m, seg.start_ms ?? 0), 0)
    const firstSeg = segs[0]
    d.add(`${plural(segs.length, 'turn')}${lastMs > 0 ? ` over ${hms(lastMs)}` : ''}${top ? `; most turns: ${clean(top[0], 40)}` : ''}`,
      [d.callRef(callId, firstSeg.start_ms ?? 0)], call.started_at, [segCite(firstSeg.id)])
    for (const seg of segs.filter(x => KEY_TURN_RE.test(x.text)).slice(0, 2)) {
      const at = segAt(call, seg)
      d.add(`${clean(seg.speaker ?? seg.speaker_label ?? 'Someone', 40)}: “${clean(seg.text, 140)}”`, [d.callRef(callId, seg.start_ms ?? 0)], at, [segCite(seg.id)])
    }
  }

  const linkEvents = db.prepare(`SELECT ${EV_COLS} FROM events WHERE call_id = ? AND kind = 'call.linked' AND card_id IS NOT NULL ORDER BY id`).all(callId) as EvRow[]
  if (linkEvents.length) {
    const cards = [...new Set(linkEvents.map(e => e.card_id as number))].slice(0, 4)
    const lastLink = linkEvents[linkEvents.length - 1]
    d.add(`Linked to ${cards.map(c => `card #${c}`).join(', ')}`, [...cards.map(c => ({ kind: 'card', id: c }) as CiteRef), d.evRef(lastLink.id)], lastLink.occurred_at, linkEvents.map(e => evCite(e.id)))
  }
  if (d.empty) return null
  return { scope: 'call', scope_key: String(callId), summary: d.text, cites: d.cites, through_event_id: Math.max(through, header?.id ?? 0) }
}

const KIND_GROUP_ORDER = ['card', 'session', 'decision', 'rule', 'call', 'activity', 'approval', 'routine', 'flow', 'ci', 'deploy', 'setting']

function dayDigest(db: Database.Database, file: IndexFileKind, dayKey: string): DigestRecord | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return null
  const from = `${dayKey}T00:00:00.000Z`
  const next = new Date(Date.parse(from) + 86_400_000).toISOString()
  const evs = db.prepare(`SELECT id, occurred_at, kind, card_id, call_id, decision_id, title, meta FROM events WHERE occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at, id`)
    .all(from, next) as Array<Pick<EvRow, 'id' | 'occurred_at' | 'kind' | 'card_id' | 'call_id' | 'decision_id' | 'title' | 'meta'>>
  if (!evs.length) return null
  const d = new DigestText(file)
  const groups = new Map<string, number>()
  for (const e of evs) { const g = e.kind.split('.')[0]; groups.set(g, (groups.get(g) ?? 0) + 1) }
  const groupText = [...groups.entries()]
    .sort((a, b) => (KIND_GROUP_ORDER.indexOf(a[0]) + 1 || 99) - (KIND_GROUP_ORDER.indexOf(b[0]) + 1 || 99) || a[0].localeCompare(b[0]))
    .map(([g, n]) => `${n} ${g}`).join(', ')
  const firstEv = evs[0], lastEv = evs[evs.length - 1]
  d.add(`${plural(evs.length, 'event')} on ${dayKey}: ${groupText}`, [d.evRef(firstEv.id), d.evRef(lastEv.id)], lastEv.occurred_at, [evCite(firstEv.id), evCite(lastEv.id)])

  const perCard = new Map<number, typeof evs>()
  for (const e of evs) if (e.card_id) perCard.set(e.card_id, [...(perCard.get(e.card_id) ?? []), e])
  const cards = [...perCard.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]).slice(0, 5)
  for (const [cardId, rows] of cards) {
    const st = [...rows].reverse().find(r => r.kind === 'card.status')
    const lastRow = st ?? rows[rows.length - 1]
    const to = st ? s(metaOf(st).to) : null
    d.add(`Card #${cardId}: ${plural(rows.length, 'event')}${to ? `, now ${clean(to, 20)}` : ''}`, [{ kind: 'card', id: cardId }, d.evRef(lastRow.id)], lastRow.occurred_at, [evCite(lastRow.id)])
  }
  if (perCard.size > cards.length) d.add(`${plural(perCard.size - cards.length, 'more card')} touched`, [d.evRef(lastEv.id)], lastEv.occurred_at, [evCite(lastEv.id)])

  for (const e of evs.filter(x => x.kind === 'call.recorded' && x.call_id).slice(0, 3)) {
    d.add(`Call ${e.call_id}: ${clean(e.title, 80)}`, [d.callRef(e.call_id as number), d.evRef(e.id)], e.occurred_at, [evCite(e.id)])
  }
  for (const e of evs.filter(x => x.kind === 'decision.decided' && x.decision_id).slice(0, 3)) {
    const label = s(metaOf(e).chosen_label) ?? s(metaOf(e).chosen)
    d.add(`Decision ${e.decision_id} decided${label ? `: ${clean(label, 60)}` : ''}`, [{ kind: 'decision', id: e.decision_id as number }, d.evRef(e.id)], e.occurred_at, [evCite(e.id)])
  }
  return { scope: 'day', scope_key: dayKey, summary: d.text, cites: d.cites, through_event_id: lastEv.id }
}

function computeDigest(db: Database.Database, file: IndexFileKind, scope: MemoryDigestScope, key: string): DigestRecord | null {
  switch (scope) {
    case 'session': return sessionDigest(db, file, key)
    case 'card': { const n = posInt(key); return n ? cardDigest(db, file, n) : null }
    case 'call': { const n = posInt(key); return n ? callDigest(db, file, n) : null }
    case 'day': return dayDigest(db, file, key)
  }
}

// ── Scopes touched by a set of events ───────────────────────────────────────

interface Touched { session: Set<string>; card: Set<string>; call: Set<string>; day: Set<string> }

const newTouched = (): Touched => ({ session: new Set(), card: new Set(), call: new Set(), day: new Set() })

function touch(t: Touched, ev: Pick<EvRow, 'session_id' | 'card_id' | 'call_id' | 'occurred_at'>): void {
  if (ev.session_id) t.session.add(ev.session_id)
  if (ev.card_id) t.card.add(String(ev.card_id))
  if (ev.call_id) t.call.add(String(ev.call_id))
  t.day.add(day(ev.occurred_at))
}

// ── Reading the log for extraction ──────────────────────────────────────────

function makeRuleSubjectOf(db: Database.Database): (id: number | null, uid: string | null) => string | null {
  const byId = db.prepare(`SELECT meta, body FROM events WHERE id = ? AND kind = 'rule.set'`)
  const byUid = db.prepare(`SELECT meta, body FROM events WHERE uid = ? AND kind = 'rule.set'`)
  return (id, uid) => {
    const row = (id ? byId.get(id) : uid ? byUid.get(uid) : undefined) as { meta: string; body: string } | undefined
    if (!row) return null
    return s(metaOf(row).subject) ?? (ruleSubjectKey(row.body) || null)
  }
}

/** Every pointer the log implies, for events with id > afterEvent and calls whose rows changed. Pure read. */
function extractFrom(db: Database.Database, opts: { afterEvent: number; afterSegment: number; afterLink: number; limit: number | null }): {
  refs: EntityRef[]; touched: Touched; calls: number[]; eventsRead: number; lastEvent: number; lastSegment: number; lastLink: number; more: boolean
} {
  const ruleSubjectOf = makeRuleSubjectOf(db)
  const lim = opts.limit ?? -1
  const evs = db.prepare(`SELECT ${EV_COLS} FROM events WHERE id > ? ORDER BY id LIMIT ?`).all(opts.afterEvent, lim) as EvRow[]
  const more = opts.limit !== null && evs.length === opts.limit
  const refs: EntityRef[] = []
  const touched = newTouched()
  for (const ev of evs) {
    refs.push(...extractEventRefs(ev, ruleSubjectOf))
    touch(touched, ev)
  }
  const lastEvent = evs.length ? evs[evs.length - 1].id : opts.afterEvent

  // Calls with a new header event, new segments or new links (bounded by the event batch, so a
  // segment whose header event is not read yet waits for the batch that reads it).
  const callIds = new Set<number>()
  const segsNew = db.prepare('SELECT DISTINCT call_id FROM call_segments WHERE id > ?').all(opts.afterSegment) as Array<{ call_id: number }>
  const linksNew = db.prepare('SELECT DISTINCT call_id FROM call_links WHERE id > ?').all(opts.afterLink) as Array<{ call_id: number }>
  for (const ev of evs) if (ev.kind === 'call.recorded' && ev.call_id) callIds.add(ev.call_id)
  const headerRead = db.prepare(`SELECT e.id FROM events e JOIN calls c ON e.uid = 'call:' || c.uid WHERE c.id = ? AND e.id <= ?`)
  for (const r of [...segsNew, ...linksNew]) if (headerRead.get(r.call_id, lastEvent)) callIds.add(r.call_id)
  let lastSegment = opts.afterSegment
  let lastLink = opts.afterLink
  for (const callId of [...callIds].sort((a, b) => a - b)) {
    const call = db.prepare('SELECT id, uid, title, started_at, ended_at, meeting_type, company, company_key, attendees FROM calls WHERE id = ?').get(callId) as CallRow | undefined
    if (!call) continue
    const header = headerRead.get(callId, lastEvent) as { id: number } | undefined
    const segs = db.prepare('SELECT id, call_id, seq, speaker, speaker_label, start_ms, text FROM call_segments WHERE call_id = ? ORDER BY seq').all(callId) as SegRow[]
    const links = db.prepare('SELECT id, call_id, action, card_id, value, at FROM call_links WHERE call_id = ? ORDER BY id').all(callId) as LinkRow[]
    refs.push(...extractCallRefs(call, header?.id ?? null, segs, links))
    touched.call.add(String(callId))
    touched.day.add(day(call.started_at))
    for (const seg of segs) lastSegment = Math.max(lastSegment, seg.id)
    for (const l of links) {
      lastLink = Math.max(lastLink, l.id)
      if (l.card_id) touched.card.add(String(l.card_id))
    }
  }
  return { refs: dedupeRefs(refs), touched, calls: [...callIds], eventsRead: evs.length, lastEvent, lastSegment, lastLink, more }
}

interface Walk { touched: Touched; eventsRead: number; lastEvent: number; lastSegment: number; lastLink: number; more: boolean }

/**
 * Walk the log from a cursor in batches of `batch` events, handing each batch's
 * pointers to `onBatch` (so a rebuild never holds every event body at once).
 * `maxBatches` null = to the end of the log.
 */
function walkLog(db: Database.Database, from: { events: number; segments: number; links: number }, batch: number, maxBatches: number | null,
  onBatch: (x: ReturnType<typeof extractFrom>) => void): Walk {
  const touched = newTouched()
  let cur = { afterEvent: from.events, afterSegment: from.segments, afterLink: from.links }
  let eventsRead = 0
  let more = false
  for (let i = 0; maxBatches === null || i < maxBatches; i++) {
    const x = extractFrom(db, { ...cur, limit: batch })
    onBatch(x)
    for (const k of ['session', 'card', 'call', 'day'] as const) for (const v of x.touched[k]) touched[k].add(v)
    eventsRead += x.eventsRead
    cur = { afterEvent: x.lastEvent, afterSegment: x.lastSegment, afterLink: x.lastLink }
    more = x.more
    if (!x.more) break
  }
  return { touched, eventsRead, lastEvent: cur.afterEvent, lastSegment: cur.afterSegment, lastLink: cur.afterLink, more }
}

// ── Writing the index ───────────────────────────────────────────────────────

const now = () => new Date().toISOString()

function readCursors(db: Database.Database): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM index_cursors').all() as Array<{ key: string; value: string }>
  return Object.fromEntries(rows.map(r => [r.key, r.value]))
}

function setCursor(db: Database.Database, key: string, value: string | number): void {
  db.prepare('INSERT INTO index_cursors (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, String(value), now())
}

function insertRefs(db: Database.Database, refs: EntityRef[]): number {
  const ins = db.prepare(
    `INSERT INTO entity_refs (entity_kind, entity_key, event_id, segment_id, call_id, at, role, label)
     VALUES (@entity_kind, @entity_key, @event_id, @segment_id, @call_id, @at, @role, @label)
     ON CONFLICT(entity_kind, entity_key, event_id, segment_id) DO NOTHING`,
  )
  let n = 0
  for (const r of refs) n += ins.run(r).changes
  return n
}

interface DigestRow { id: number; scope: string; scope_key: string; summary: string; cites: string; through_event_id: number; superseded_by: number | null }

/**
 * Store a digest for one scope. Same text and cites as the current one = no write.
 * Otherwise the new row becomes current and the old one points at it (`superseded_by`).
 * A scope the log no longer supports (null) loses its digests: the log wins.
 */
function storeDigest(db: Database.Database, scope: MemoryDigestScope, key: string, rec: DigestRecord | null): boolean {
  const cur = db.prepare('SELECT * FROM digests WHERE scope = ? AND scope_key = ? AND superseded_by IS NULL').get(scope, key) as DigestRow | undefined
  if (!rec) {
    if (!cur) return false
    db.prepare('DELETE FROM digests WHERE scope = ? AND scope_key = ?').run(scope, key)
    return true
  }
  const cites = JSON.stringify(rec.cites)
  if (cur && cur.summary === rec.summary && cur.cites === cites) return false
  if (cur) db.prepare('UPDATE digests SET superseded_by = 0 WHERE id = ?').run(cur.id)
  const id = Number(db.prepare(
    `INSERT INTO digests (scope, scope_key, summary, cites, through_event_id, model, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)`,
  ).run(scope, key, rec.summary, cites, rec.through_event_id, now()).lastInsertRowid)
  if (cur) db.prepare('UPDATE digests SET superseded_by = ? WHERE id = ?').run(id, cur.id)
  return true
}

function refreshDigests(db: Database.Database, file: IndexFileKind, touched: Touched): number {
  let n = 0
  for (const scope of ['session', 'card', 'call', 'day'] as const) {
    for (const key of [...touched[scope]].sort()) {
      if (storeDigest(db, scope, key, computeDigest(db, file, scope, key))) n++
    }
  }
  return n
}

function purgeMarker(db: Database.Database): string {
  const r = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m FROM purges').get() as { n: number; m: number }
  return `${r.n}:${r.m}`
}

export interface IndexRunResult {
  file: string
  mode: 'incremental' | 'rebuild' | 'missing'
  /** Why a refresh became a rebuild (version, purge, log_behind_cursor, first_run). */
  reason: string | null
  events_read: number
  refs_added: number
  digests_written: number
  through_event_id: number
  more: boolean
}

function fileLabel(ref: MemoryFileRef & { kind: IndexFileKind }): string {
  return ref.kind === 'restricted' ? `${ref.workspace}.restricted` : ref.workspace
}

function runIndex(db: Database.Database, ref: MemoryFileRef & { kind: IndexFileKind }, mode: 'incremental' | 'rebuild', reason: string | null, limit: number | null): IndexRunResult {
  return db.transaction((): IndexRunResult => {
    if (mode === 'rebuild') {
      db.prepare('DELETE FROM entity_refs').run()
      db.prepare('DELETE FROM digests').run()
      db.prepare('DELETE FROM index_cursors').run()
    }
    const c = readCursors(db)
    const dropCallRefs = db.prepare(`DELETE FROM entity_refs WHERE ${CALL_REF_SQL}`)
    let refsAdded = 0
    const from = { events: Number(c.events ?? 0), segments: Number(c.segments ?? 0), links: Number(c.links ?? 0) }
    const x = walkLog(db, from, limit ?? INDEX_BATCH, mode === 'rebuild' ? null : 1, b => {
      for (const callId of b.calls) dropCallRefs.run(callId)
      refsAdded += insertRefs(db, b.refs)
    })
    const digests = refreshDigests(db, ref.kind, x.touched)
    setCursor(db, 'version', INDEX_VERSION)
    setCursor(db, 'events', x.lastEvent)
    setCursor(db, 'segments', x.lastSegment)
    setCursor(db, 'links', x.lastLink)
    setCursor(db, 'purges', purgeMarker(db))
    return {
      file: fileLabel(ref), mode, reason, events_read: x.eventsRead,
      refs_added: refsAdded, digests_written: digests, through_event_id: x.lastEvent, more: x.more,
    }
  })()
}

/** Why the stored index can no longer be extended and must be rebuilt, or null. */
function rebuildReason(db: Database.Database): string | null {
  const c = readCursors(db)
  if (c.version === undefined) {
    const any = db.prepare('SELECT 1 FROM entity_refs LIMIT 1').get() || db.prepare('SELECT 1 FROM digests LIMIT 1').get()
    return any ? 'no_cursor' : null
  }
  if (Number(c.version) !== INDEX_VERSION) return 'version'
  if ((c.purges ?? '0:0') !== purgeMarker(db)) return 'purge'
  const maxId = (db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get() as { m: number }).m
  if (Number(c.events ?? 0) > maxId) return 'log_behind_cursor'
  return null
}

const missing = (ref: MemoryFileRef & { kind: IndexFileKind }): IndexRunResult =>
  ({ file: fileLabel(ref), mode: 'missing', reason: 'no memory file', events_read: 0, refs_added: 0, digests_written: 0, through_event_id: 0, more: false })

/**
 * Bring one file's index up to date with its log. Reads at most `limit` new
 * events (default INDEX_BATCH; `more: true` = call again). Becomes a full
 * rebuild when the stored index cannot be extended safely (see rebuildReason).
 */
export function refreshIndex(target: string | MemoryFileRef, opts: { limit?: number } = {}): IndexRunResult {
  const ref = indexRef(target)
  const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : INDEX_BATCH
  return withIndexWriter(ref, db => {
    const reason = rebuildReason(db)
    return reason ? runIndex(db, ref, 'rebuild', reason, INDEX_BATCH) : runIndex(db, ref, 'incremental', null, limit)
  }) ?? missing(ref)
}

/**
 * Drop one file's index and compute it again from its log, in one transaction (readers see
 * old or new, never half). The log is read in batches of `batch` events (default INDEX_BATCH).
 */
export function rebuildIndex(target: string | MemoryFileRef, opts: { batch?: number } = {}): IndexRunResult {
  const ref = indexRef(target)
  const batch = opts.batch && opts.batch > 0 ? Math.floor(opts.batch) : INDEX_BATCH
  return withIndexWriter(ref, db => runIndex(db, ref, 'rebuild', 'requested', batch)) ?? missing(ref)
}

// ── Check: recompute in memory, compare ────────────────────────────────────

export interface IndexCheck {
  file: string
  ok: boolean
  events: number
  /** Events the index has not read yet. */
  behind: number
  refs: { expected: number; stored: number; missing: string[]; extra: string[] }
  digests: { expected: number; stored: number; mismatched: string[]; missing: string[]; extra: string[] }
}

const SAMPLE = 20

/**
 * Recompute the whole index from the log (read-only, in memory) and compare it
 * with what is stored. Any difference means the index disagrees with the log;
 * `reconcileIndex` then rebuilds it. Lists are capped at 20 samples each.
 */
export function checkIndex(target: string | MemoryFileRef): IndexCheck {
  const ref = indexRef(target)
  const empty: IndexCheck = { file: fileLabel(ref), ok: true, events: 0, behind: 0, refs: { expected: 0, stored: 0, missing: [], extra: [] }, digests: { expected: 0, stored: 0, mismatched: [], missing: [], extra: [] } }
  return withMemoryReader(ref, db => {
    const expected = new Map<string, EntityRef>()
    const byCall = new Map<number, Set<string>>()
    const x = walkLog(db, { events: 0, segments: 0, links: 0 }, INDEX_BATCH, null, b => {
      // A call re-read in a later batch replaces its call pointers, as runIndex does.
      for (const callId of b.calls) {
        for (const k of byCall.get(callId) ?? []) expected.delete(k)
        byCall.delete(callId)
      }
      for (const r of b.refs) {
        const k = refKey(r)
        if (expected.has(k)) continue
        expected.set(k, r)
        if (r.call_id !== null && isCallRef(r)) byCall.set(r.call_id, (byCall.get(r.call_id) ?? new Set()).add(k))
      }
    })
    const events = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n
    const c = readCursors(db)
    const behind = (db.prepare('SELECT COUNT(*) AS n FROM events WHERE id > ?').get(Number(c.events ?? 0)) as { n: number }).n

    const stored = db.prepare('SELECT entity_kind, entity_key, event_id, segment_id, call_id, at, role, label FROM entity_refs').all() as EntityRef[]
    const storedKeys = new Set(stored.map(refKey))
    const show = (k: string) => k.split('\u0000').join(' ')
    const missingRefs = [...expected.keys()].filter(k => !storedKeys.has(k))
    const extraRefs = stored.map(refKey).filter(k => !expected.has(k))
    // A stored pointer that exists but now says something else (moved time, other role) also disagrees.
    const changed = stored.filter(r => {
      const e = expected.get(refKey(r))
      return e && (e.at !== r.at || e.role !== r.role || (e.label ?? null) !== (r.label ?? null) || (e.call_id ?? null) !== (r.call_id ?? null))
    }).map(refKey)

    const wanted = new Map<string, DigestRecord>()
    for (const scope of ['session', 'card', 'call', 'day'] as const) {
      for (const key of x.touched[scope]) {
        const rec = computeDigest(db, ref.kind, scope, key)
        if (rec) wanted.set(`${scope}:${key}`, rec)
      }
    }
    const current = db.prepare('SELECT * FROM digests WHERE superseded_by IS NULL').all() as DigestRow[]
    const currentByKey = new Map(current.map(d => [`${d.scope}:${d.scope_key}`, d]))
    const mismatched = [...wanted.entries()].filter(([k, w]) => {
      const cur = currentByKey.get(k)
      return cur && (cur.summary !== w.summary || cur.cites !== JSON.stringify(w.cites))
    }).map(([k]) => k)
    const missingD = [...wanted.keys()].filter(k => !currentByKey.has(k))
    const extraD = [...currentByKey.keys()].filter(k => !wanted.has(k))
    // Any digest row (current or superseded) whose cites name a row the log no longer has.
    const ev = db.prepare('SELECT 1 FROM events WHERE id = ?')
    const sg = db.prepare('SELECT 1 FROM call_segments WHERE id = ?')
    for (const d of db.prepare('SELECT * FROM digests').all() as DigestRow[]) {
      let cites: MemoryDigestCite[] = []
      try { cites = JSON.parse(d.cites) } catch { /* unreadable = disagreement */ extraD.push(`${d.scope}:${d.scope_key}#${d.id}`) }
      if (cites.some(ci => !(ci.kind === 'segment' ? sg.get(ci.id) : ev.get(ci.id)))) extraD.push(`${d.scope}:${d.scope_key}#${d.id}`)
    }

    const ok = behind === 0 && !missingRefs.length && !extraRefs.length && !changed.length && !mismatched.length && !missingD.length && !extraD.length
    return {
      file: fileLabel(ref), ok, events, behind,
      refs: { expected: expected.size, stored: stored.length, missing: missingRefs.slice(0, SAMPLE).map(show), extra: [...extraRefs, ...changed].slice(0, SAMPLE).map(show) },
      digests: { expected: wanted.size, stored: current.length, mismatched: mismatched.slice(0, SAMPLE), missing: missingD.slice(0, SAMPLE), extra: extraD.slice(0, SAMPLE) },
    }
  }, empty)
}

/** The log wins: when the stored index disagrees with it in any way, rebuild. */
export function reconcileIndex(target: string | MemoryFileRef): { check: IndexCheck; rebuilt: IndexRunResult | null } {
  const check = checkIndex(target)
  return { check, rebuilt: check.ok ? null : rebuildIndex(target) }
}

// ── Every file ──────────────────────────────────────────────────────────────

const FILE_RE = /^([a-z0-9][a-z0-9_-]{0,63})(\.restricted)?\.db$/

/** The workspace and restricted memory files that exist (person files are never indexed). */
export function indexableMemoryFiles(): Array<MemoryFileRef & { kind: IndexFileKind }> {
  let names: string[] = []
  try { names = fs.readdirSync(memoryDir()) } catch { return [] }
  const out: Array<MemoryFileRef & { kind: IndexFileKind }> = []
  for (const n of names.sort()) {
    const m = FILE_RE.exec(n)
    if (!m) continue
    try { if (!fs.statSync(path.join(memoryDir(), n)).isFile()) continue } catch { continue }
    out.push({ kind: m[2] ? 'restricted' : 'workspace', workspace: m[1] })
  }
  return out
}

/** One incremental pass over every indexable file (the ingest tick). A failure in one file never stops the others. */
export function refreshAllIndexes(opts: { limit?: number } = {}): Array<IndexRunResult | { file: string; error: string }> {
  return indexableMemoryFiles().map(ref => {
    try { return refreshIndex(ref, opts) } catch (err) {
      return { file: fileLabel(ref), error: err instanceof Error ? err.message : String(err) }
    }
  })
}
