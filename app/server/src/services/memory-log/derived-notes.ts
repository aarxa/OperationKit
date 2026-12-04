/**
 * Vault notes as derived, cited views over the event log (obj 902187,
 * docs/design/EVENT-LOG-MEMORY.md §10 "What changes for each note").
 *
 *   open-loops.md  The loop list is GENERATED from the log: each open card the
 *                  bot owns becomes one numbered line, built only from that
 *                  card's events (status, PR, verdict, pending decisions, a
 *                  secret or a blocker raised after the last move), and ends
 *                  with a cite to its newest event. It lives between two
 *                  markers; everything outside them (the bot's own "Next steps",
 *                  an older hand-written list) is kept exactly as written.
 *   journal.md     The server adds one cited line per finished card, merged PR
 *                  and decided decision of the bot's cards. Lines the bot wrote
 *                  are never touched. A server line (it cites exactly one of
 *                  those events, stamped with that event's time) is rewritten
 *                  from the log on each rebuild, so a wrong wording heals itself.
 *   profile.md     Not generated (lasting rules are judgement); checked only
 *                  (cite-verify.ts).
 *
 * Deterministic: the same log, the same card list and the same `now` give the
 * same bytes. No model call. A line is only ever made of fields the log holds;
 * the one input from outside the log is WHICH cards the bot owns (the board's
 * ownership rule, `cardIdsOwnedByBot`), plus a card title used only as a label
 * when no event carries one.
 *
 * Writing (`rebuildBotNotes`) is off unless the bot is on
 * `settings.memory_derived_notes_bots` (no row = no bot). It writes only into
 * the bot's own folder inside the requested workspace's knowledge folder
 * (`findBotMemoryDir` + the same symlink-safe write as the journal roll-over),
 * runs the bot-memory scrubber first, and never changes where the vault lives.
 */
import type Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { citeTimeText, formatCite, parseCites, stripCiteMarks, type CiteRef } from '../../../../shared/memory-cite.js'
import { openMemoryReader, toMemoryFileRef } from './store.js'
import { contentForKbWrite } from './bot-memory-redact.js'

// ── Settings ───────────────────────────────────────────────────────────────

/** Bots whose open-loops list and server journal lines are derived from the log (§13 step 5). No row = none. */
export const DERIVED_NOTES_SETTING = 'memory_derived_notes_bots'
/** Show `newer` / `missing` / `uncited` marks in the memory prompt blocks (§13 step 3). Off unless '1'. */
export const CITE_MARKS_SETTING = 'memory_cite_marks'

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/

function setting(db: Database.Database, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}

export function derivedNotesBots(db: Database.Database): string[] {
  const v = (setting(db, DERIVED_NOTES_SETTING) ?? '').trim().toLowerCase()
  if (!v || v === '0' || v === 'off' || v === 'false') return []
  return v.split(',').map(s => s.trim()).filter(s => SLUG.test(s))
}

export function derivedNotesEnabledFor(slug: string, db: Database.Database): boolean {
  return derivedNotesBots(db).includes(String(slug ?? '').toLowerCase())
}

export function citeMarksEnabled(db: Database.Database): boolean {
  return (setting(db, CITE_MARKS_SETTING) ?? '').trim() === '1'
}

// ── Reading a card's history from the log ──────────────────────────────────

interface Ev {
  id: number; occurred_at: string; kind: string; title: string; card_id: number | null; decision_id: number | null; meta: Record<string, unknown>
}

function readCardEvents(db: Database.Database, cardIds: number[]): Map<number, Ev[]> {
  const out = new Map<number, Ev[]>()
  const ids = [...new Set(cardIds.filter(n => Number.isSafeInteger(n) && n > 0))]
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    const rows = db.prepare(
      `SELECT id, occurred_at, kind, title, card_id, decision_id, meta FROM events
        WHERE card_id IN (${chunk.map(() => '?').join(', ')}) ORDER BY occurred_at, id`,
    ).all(...chunk) as Array<Omit<Ev, 'meta'> & { meta: string }>
    for (const r of rows) {
      let meta: Record<string, unknown> = {}
      try {
        const m = JSON.parse(r.meta)
        if (m && typeof m === 'object' && !Array.isArray(m)) meta = m
      } catch { /* keep {} */ }
      const list = out.get(r.card_id!) ?? []
      list.push({ ...r, meta })
      out.set(r.card_id!, list)
    }
  }
  return out
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const int = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}
const last = <T>(xs: T[], f: (x: T) => boolean): T | null => {
  for (let i = xs.length - 1; i >= 0; i--) if (f(xs[i])) return xs[i]
  return null
}

export const CLOSED_STATUSES = new Set(['done', 'cancelled'])

export interface PendingDecision { id: number; title: string; raised: Ev }

/** What the log says about one card. Every field comes from one of its events. */
export interface CardFromLog {
  id: number
  title: string | null
  status: string | null
  statusEvent: Ev | null
  opened: Ev | null
  pr: { number: number | null; state: string | null; event: Ev } | null
  verdict: { value: string; event: Ev } | null
  deleted: Ev | null
  pendingDecisions: PendingDecision[]
  /** A secret request or blocker raised AFTER the last status move (the log has no "cleared" row for either). */
  needsSecret: Ev | null
  blocker: Ev | null
  newest: Ev
}

const DECISION_CLOSED = new Set(['decision.decided', 'decision.applied', 'decision.withdrawn'])

export function cardFromLog(id: number, evs: Ev[]): CardFromLog | null {
  if (!evs.length) return null
  const statusEv = last(evs, e => e.kind === 'card.status' && !!str(e.meta.to)) ?? last(evs, e => e.kind === 'card.created' && !!str(e.meta.to))
  const titled = last(evs, e => !!(str(e.meta.title_snapshot) ?? str(e.meta.title)))
  const prEv = last(evs, e => e.kind === 'card.pr')
  const verdictEv = last(evs, e => e.kind === 'card.verdict' && !!str(e.meta.to))
  const after = (e: Ev | null) => (x: Ev) => !e || x.occurred_at > e.occurred_at || (x.occurred_at === e.occurred_at && x.id > e.id)
  const sinceStatus = evs.filter(after(statusEv))
  const pending: PendingDecision[] = []
  for (const e of evs) {
    if (e.kind !== 'decision.raised' || !e.decision_id) continue
    const closed = evs.some(x => x.decision_id === e.decision_id && DECISION_CLOSED.has(x.kind) && after(e)(x))
    if (!closed) pending.push({ id: e.decision_id, title: e.title, raised: e })
  }
  const secretAsk = last(sinceStatus, e => e.kind === 'card.needs_secret')
  const secretFilled = secretAsk ? sinceStatus.some(x => x.kind === 'secret.filled' && after(secretAsk)(x)) : false
  return {
    id,
    title: titled ? (str(titled.meta.title_snapshot) ?? str(titled.meta.title)) : null,
    status: statusEv ? str(statusEv.meta.to) : null,
    statusEvent: statusEv,
    opened: evs.find(e => e.kind === 'card.created') ?? null,
    pr: prEv ? { number: int(prEv.meta.pr_number), state: str(prEv.meta.to), event: prEv } : null,
    verdict: verdictEv ? { value: str(verdictEv.meta.to)!, event: verdictEv } : null,
    deleted: last(evs, e => e.kind === 'card.deleted'),
    pendingDecisions: pending,
    needsSecret: secretAsk && !secretFilled ? secretAsk : null,
    blocker: last(sinceStatus, e => e.kind === 'card.blocked'),
    newest: evs[evs.length - 1],
  }
}

/** Read the named cards from one workspace's log. Cards with no rows there are listed in `absent`. */
export function cardsFromLog(workspace: string, cardIds: number[]): { cards: CardFromLog[]; absent: number[]; throughEventId: number | null } {
  const db = openMemoryReader(toMemoryFileRef(workspace))
  const ids = [...new Set(cardIds.filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
  if (!db) return { cards: [], absent: ids, throughEventId: null }
  try {
    const byCard = readCardEvents(db, ids)
    const cards: CardFromLog[] = []
    const absent: number[] = []
    for (const id of ids) {
      const c = cardFromLog(id, byCard.get(id) ?? [])
      if (c) cards.push(c)
      else absent.push(id)
    }
    const through = (db.prepare('SELECT MAX(id) AS id FROM events').get() as { id: number | null }).id
    return { cards, absent, throughEventId: through }
  } finally {
    db.close()
  }
}

// ── Open loops ─────────────────────────────────────────────────────────────

export const DERIVED_OPEN = '<!-- derived:open-loops'
export const DERIVED_CLOSE = '<!-- /derived:open-loops -->'
export const DERIVED_OPEN_LINE =
  `${DERIVED_OPEN} v1: written by the server from the event log. Do not edit between these markers; a rebuild replaces it. -->`
export const BOT_NOTES_HEADING = '## Next steps (yours)'
export const KEPT_HEADING = '## Earlier hand-written list (kept as written; not checked against the log)'
export const DERIVED_STALE_AFTER_DAYS = 3

const STATUS_TEXT: Record<string, string> = {
  planning: 'Being planned',
  queue: 'Queued, not started',
  working: 'Being worked on',
  ai_review: 'In AI review',
  review: 'In review',
}

export type LoopOwner = 'owner' | 'bot' | 'review'

export interface DerivedLoop {
  card: number
  waitingOn: LoopOwner
  line: string
  /** The newest event the line is built from (its cite). */
  eventId: number
  at: string
}

export interface DeriveOpenLoopsInput {
  workspace: string
  /** The cards the bot owns (the board's ownership rule). Every fact about them comes from the log. */
  cardIds: number[]
  /** Who "Waiting on" the owner section names. */
  owner: string
  botName: string
  /** A label for a card no event names. Never a fact. */
  titles?: Record<number, string>
  now?: Date
  staleAfterDays?: number
}

export interface DerivedOpenLoops {
  /** The block between (and including) the markers. */
  block: string
  loops: DerivedLoop[]
  /** Cards the bot owns that have no row in this workspace's log yet. */
  absent: number[]
  throughEventId: number | null
}

function clean(s: string): string {
  return stripCiteMarks(s).replace(/\[src:[^\]]*\]/g, '').replace(/[\r\n]+/g, ' ').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
}

function loopLine(c: CardFromLog, input: DeriveOpenLoopsInput, now: Date): DerivedLoop {
  const title = clean(c.title ?? input.titles?.[c.id] ?? '') || `Card #${c.id}`
  const opened = c.opened ? `, opened ${c.opened.occurred_at.slice(0, 10)}` : ''
  const parts: string[] = []
  const status = c.status ?? 'unknown'
  let st = STATUS_TEXT[status] ?? `Status ${status}`
  if (status === 'review' && c.verdict) st += ` (AI review: ${c.verdict.value})`
  if (c.pr?.number) st += `; PR ${c.pr.number}${c.pr.state ? ` ${c.pr.state}` : ''}`
  const staleMs = (input.staleAfterDays ?? DERIVED_STALE_AFTER_DAYS) * 86_400_000
  const stale = now.getTime() - Date.parse(c.newest.occurred_at) > staleMs
  parts.push(`${stale ? `STALE since ${c.newest.occurred_at.slice(0, 10)}. ` : ''}${st}`)
  for (const d of c.pendingDecisions) parts.push(`Decision ${d.id} open since ${d.raised.occurred_at.slice(0, 10)}: ${clean(d.title) || 'no title'}`)
  if (c.needsSecret) parts.push(`Asked for a secret on ${c.needsSecret.occurred_at.slice(0, 10)}`)
  if (c.blocker) parts.push(`Blocker raised on ${c.blocker.occurred_at.slice(0, 10)}`)

  let waitingOn: LoopOwner = 'bot'
  if (c.pendingDecisions.length || c.needsSecret || c.blocker || status === 'review') waitingOn = 'owner'
  else if (status === 'ai_review') waitingOn = 'review'
  const who = waitingOn === 'owner' ? input.owner : waitingOn === 'review' ? 'the AI reviewer' : input.botName

  const refs: CiteRef[] = [{ kind: 'card', id: c.id }, ...c.pendingDecisions.map(d => ({ kind: 'decision' as const, id: d.id })), { kind: 'event', file: 'workspace', id: c.newest.id }]
  const line = `**${title}** (#${c.id}${opened}). ${parts.join('. ')}. Waiting on: ${who}. ${formatCite(refs, c.newest.occurred_at)}`
  return { card: c.id, waitingOn, line, eventId: c.newest.id, at: c.newest.occurred_at }
}

/** The derived loop block for a bot. Closed, deleted and unknown cards are left out. */
export function deriveOpenLoops(input: DeriveOpenLoopsInput): DerivedOpenLoops {
  const now = input.now ?? new Date()
  const { cards, absent, throughEventId } = cardsFromLog(input.workspace, input.cardIds)
  const loops = cards
    .filter(c => !c.deleted && !(c.status && CLOSED_STATUSES.has(c.status)))
    .map(c => loopLine(c, input, now))
  // Owner first, then the bot, then AI review; inside a section the one waiting longest first.
  const order: LoopOwner[] = ['owner', 'bot', 'review']
  const heading: Record<LoopOwner, string> = {
    owner: `## Waiting on ${clean(input.owner) || 'the owner'}`,
    bot: `## Waiting on ${clean(input.botName) || 'the bot'}`,
    review: '## Waiting on the AI reviewer',
  }
  const lines: string[] = [DERIVED_OPEN_LINE]
  lines.push(throughEventId
    ? `Rebuilt from the event log through ev ${throughEventId}. Each line cites the newest event it was built from.`
    : 'Rebuilt from the event log: this workspace has no log yet.')
  for (const o of order) {
    const sec = loops.filter(l => l.waitingOn === o).sort((a, b) => (a.at === b.at ? a.card - b.card : a.at < b.at ? -1 : 1))
    lines.push('', heading[o])
    if (!sec.length) lines.push('_Nothing._')
    sec.forEach((l, i) => lines.push(`${i + 1}. ${l.line}`))
  }
  if (absent.length) {
    lines.push('', '## Not in the log yet', `- Cards ${absent.map(n => `#${n}`).join(', ')} have no events in this workspace's log, so nothing is said about them here. [src: none]`)
  }
  lines.push(DERIVED_CLOSE)
  return { block: lines.join('\n'), loops, absent, throughEventId }
}

/**
 * The new open-loops.md: the derived block replaces the old one; everything
 * else in the file is kept as written. A file with no block yet (a list the
 * bot kept by hand) keeps its whole old text below the block under
 * KEPT_HEADING, so nothing a person or bot wrote is lost.
 */
export function renderOpenLoopsFile(existing: string | null | undefined, block: string, botName: string): string {
  const old = String(existing ?? '').replace(/\r\n/g, '\n')
  const start = old.indexOf(DERIVED_OPEN)
  const end = old.indexOf(DERIVED_CLOSE)
  if (start >= 0 && end > start) {
    return `${old.slice(0, start)}${block}${old.slice(end + DERIVED_CLOSE.length)}`.replace(/\n*$/, '\n')
  }
  const head = `# Open loops: ${clean(botName) || 'bot'}`
  const notes = `${BOT_NOTES_HEADING}\n\nYour own next step per loop, one line each: \`- #<card>: <next step>\`. The server never edits this section.`
  const body = old.trim()
  // A hand-kept list starts with its own title; drop only that one line when it is the same title.
  const kept = body.startsWith(head) ? body.slice(head.length).trim() : body
  return [head, '', block, '', notes, ...(kept ? ['', KEPT_HEADING, '', kept] : [])].join('\n') + '\n'
}

// ── Journal ────────────────────────────────────────────────────────────────

export interface DerivedJournalLine {
  eventId: number
  at: string
  card: number | null
  line: string
}

function journalEvent(e: Ev, title: string | null): string | null {
  const t = title ? ` ${title}` : ''
  if (e.kind === 'card.status') {
    const to = str(e.meta.to)
    if (to === 'done') return `#${e.card_id}${t} done`
    if (to === 'cancelled') return `#${e.card_id}${t} cancelled`
    return null
  }
  if (e.kind === 'card.pr' && str(e.meta.to)?.toLowerCase() === 'merged') {
    const n = int(e.meta.pr_number)
    return `PR ${n ?? '(number unknown)'} merged for #${e.card_id}${t}`
  }
  if (e.kind === 'decision.decided' && e.decision_id) {
    const choice = str(e.meta.choice) ?? str(e.meta.option)
    return `decision ${e.decision_id} on #${e.card_id} decided${choice ? `: ${clean(choice)}` : ''}${e.title ? ` (${clean(e.title)})` : ''}`
  }
  return null
}

/** One cited journal line per finished card, merged PR and decided decision of these cards. Newest first. */
export function deriveJournalLines(workspace: string, cardIds: number[], opts: { since?: string; titles?: Record<number, string> } = {}): DerivedJournalLine[] {
  const db = openMemoryReader(toMemoryFileRef(workspace))
  if (!db) return []
  try {
    const out: DerivedJournalLine[] = []
    for (const [card, evs] of readCardEvents(db, cardIds)) {
      const c = cardFromLog(card, evs)
      const title = clean(c?.title ?? opts.titles?.[card] ?? '') || null
      for (const e of evs) {
        if (opts.since && e.occurred_at < opts.since) continue
        const what = journalEvent(e, title)
        if (!what) continue
        const refs: CiteRef[] = [{ kind: 'card', id: card }]
        if (e.kind === 'decision.decided' && e.decision_id) refs.push({ kind: 'decision', id: e.decision_id })
        refs.push({ kind: 'event', file: 'workspace', id: e.id })
        out.push({ eventId: e.id, at: e.occurred_at, card, line: `- ${citeTimeText(e.occurred_at)}: ${what}. ${formatCite(refs, e.occurred_at)}` })
      }
    }
    return out.sort((a, b) => (a.at === b.at ? b.eventId - a.eventId : a.at < b.at ? 1 : -1))
  } finally {
    db.close()
  }
}

/** The workspace event ids a text cites (`ev 12`, not `ev r12` / `ev p12`). */
export function citedEventIds(text: string): Set<number> {
  const ids = new Set<number>()
  for (const c of parseCites(text)) for (const r of c.refs) if (r.kind === 'event' && r.file === 'workspace') ids.add(r.id)
  return ids
}

export interface JournalMerge { text: string; added: number; updated: number }

const ENTRY = /^[-*]\s+(?:\*\*|__)?(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/

/**
 * Merge server lines into a journal. A line the server wrote before (it cites
 * exactly one of `lines`' events and starts with that event's own time) is
 * replaced by the fresh text; a new event is inserted in date order (newest first); a line that
 * already sits in an archive (`archivedIds`) is not added again; every other
 * line is left exactly as it is.
 */
export function mergeJournal(existing: string | null | undefined, lines: DerivedJournalLine[], opts: { botName: string; archivedIds?: Set<number> }): JournalMerge {
  const old = String(existing ?? '').replace(/\r\n/g, '\n')
  const fileLines = old ? old.replace(/\n+$/, '').split('\n') : [`# ${clean(opts.botName) || 'bot'} journal`, '']
  const byEvent = new Map(lines.map(l => [l.eventId, l]))
  const done = new Set<number>()
  let updated = 0
  for (let i = 0; i < fileLines.length; i++) {
    if (!ENTRY.test(fileLines[i])) continue
    const ids = [...citedEventIds(fileLines[i])]
    const own = ids.length === 1 ? byEvent.get(ids[0]) : undefined
    // Only a line that cites exactly one server event, stamped with that event's own time, is the
    // server's line (the same entry); any other line citing it is the bot's and is left alone.
    if (!own || !fileLines[i].startsWith(`- ${citeTimeText(own.at)}: `)) {
      for (const id of ids) if (byEvent.has(id)) done.add(id)
      continue
    }
    done.add(own.eventId)
    if (fileLines[i] !== own.line) {
      fileLines[i] = own.line
      updated++
    }
  }
  const fresh = lines.filter(l => !done.has(l.eventId) && !opts.archivedIds?.has(l.eventId))
  // Oldest first, so each insert lands above the entries it is newer than.
  for (const l of [...fresh].reverse()) {
    const key = l.at.slice(0, 16).replace('T', ' ')
    let at = fileLines.findIndex(x => {
      const m = ENTRY.exec(x)
      return !!m && `${m[1]} ${m[2] ?? '00:00'}` <= key
    })
    if (at < 0) {
      // Older than every entry: after the last entry (or after the head when there is none).
      const lastEntry = fileLines.reduce((acc, x, i) => (ENTRY.test(x) ? i : acc), -1)
      if (lastEntry >= 0) at = lastEntry + 1
      else {
        if (fileLines[fileLines.length - 1] !== '') fileLines.push('')
        at = fileLines.length
      }
    }
    fileLines.splice(at, 0, l.line)
  }
  return { text: `${fileLines.join('\n')}\n`, added: fresh.length, updated }
}

// ── Rebuild (writes) ───────────────────────────────────────────────────────

export interface BotNotesDir { rel: string; abs: string; workspace: string | null }

export interface RebuildInput {
  slug: string
  workspace: string
  botName: string
  owner: string
  cardIds: number[]
  titles?: Record<number, string>
  /** The bot's folder (`findBotMemoryDir`); must sit in `workspace`'s folder. */
  dir: BotNotesDir | null
  kbRoot: string
  db: Database.Database
  now?: Date
  /** Only compute; write nothing. Allowed for any bot. */
  dryRun?: boolean
  /** Journal lines from this time on (default: everything in the log). */
  since?: string
  /** Seams for the shared write helpers (bot-memory.ts). */
  safeToWrite: (abs: string, root: string) => boolean
  writeAtomic: (abs: string, content: string) => void
  noteChanged?: (...abs: string[]) => void
}

export type RebuildResult =
  | {
      ok: true
      dryRun: boolean
      openLoops: { rel: string; changed: boolean; text: string; loops: number; absent: number[] }
      journal: { rel: string; changed: boolean; text: string; added: number; updated: number }
    }
  | { ok: false; reason: 'off' | 'no_dir' | 'wrong_workspace' | 'unsafe_path' | 'not_redactable' }

function readIfFile(abs: string): string | null {
  try {
    const st = fs.lstatSync(abs)
    if (!st.isFile()) return null
    return fs.readFileSync(abs, 'utf8')
  } catch {
    return null
  }
}

function archivedEventIds(dirAbs: string): Set<number> {
  const ids = new Set<number>()
  const arch = path.join(dirAbs, 'journal-archive')
  let names: string[] = []
  try { names = fs.readdirSync(arch).filter(n => /^\d{4}-\d{2}\.md$/.test(n)) } catch { return ids }
  for (const n of names) for (const id of citedEventIds(readIfFile(path.join(arch, n)) ?? '')) ids.add(id)
  return ids
}

/**
 * Regenerate a bot's open-loops.md (derived block) and the server lines of its
 * journal.md from the log. Writes only when the bot is on
 * `memory_derived_notes_bots` and `dryRun` is not set.
 */
export function rebuildBotNotes(input: RebuildInput): RebuildResult {
  toMemoryFileRef(input.workspace)
  if (!input.dryRun && !derivedNotesEnabledFor(input.slug, input.db)) return { ok: false, reason: 'off' }
  const dir = input.dir
  if (!dir) return { ok: false, reason: 'no_dir' }
  if (dir.workspace !== input.workspace) return { ok: false, reason: 'wrong_workspace' }
  const root = path.resolve(input.kbRoot)
  const loopsAbs = path.join(dir.abs, 'open-loops.md')
  const journalAbs = path.join(dir.abs, 'journal.md')
  if (!input.safeToWrite(loopsAbs, root) || !input.safeToWrite(journalAbs, root)) return { ok: false, reason: 'unsafe_path' }

  const derived = deriveOpenLoops({
    workspace: input.workspace, cardIds: input.cardIds, owner: input.owner, botName: input.botName, titles: input.titles, now: input.now,
  })
  const oldLoops = readIfFile(loopsAbs)
  const loopsText = renderOpenLoopsFile(oldLoops, derived.block, input.botName)
  const oldJournal = readIfFile(journalAbs)
  const j = mergeJournal(oldJournal, deriveJournalLines(input.workspace, input.cardIds, { since: input.since, titles: input.titles }), {
    botName: input.botName,
    archivedIds: archivedEventIds(dir.abs),
  })

  let loopsOut = loopsText
  let journalOut = j.text
  try {
    loopsOut = contentForKbWrite(`${dir.rel}/open-loops.md`, loopsText).text
    journalOut = contentForKbWrite(`${dir.rel}/journal.md`, j.text).text
  } catch {
    return { ok: false, reason: 'not_redactable' }
  }
  const loopsChanged = loopsOut !== (oldLoops ?? null)
  const journalChanged = (j.added > 0 || j.updated > 0) && journalOut !== oldJournal
  if (!input.dryRun) {
    const written: string[] = []
    if (loopsChanged) { input.writeAtomic(loopsAbs, loopsOut); written.push(loopsAbs) }
    if (journalChanged) { input.writeAtomic(journalAbs, journalOut); written.push(journalAbs) }
    if (written.length) input.noteChanged?.(...written)
  }
  return {
    ok: true,
    dryRun: !!input.dryRun,
    openLoops: { rel: `${dir.rel}/open-loops.md`, changed: loopsChanged, text: loopsOut, loops: derived.loops.length, absent: derived.absent },
    journal: { rel: `${dir.rel}/journal.md`, changed: journalChanged, text: journalOut, added: j.added, updated: j.updated },
  }
}
