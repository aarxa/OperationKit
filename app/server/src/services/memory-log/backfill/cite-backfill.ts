/**
 * One-time cite backfill for a bot's memory files (obj 902189,
 * docs/design/EVENT-LOG-MEMORY.md §13 step 4). Per bot, per workspace, DRY RUN
 * unless `apply`.
 *
 * For each existing line of `workspaces/<ws>/bots/<slug>/{journal,profile,open-loops}.md`
 * that carries no `[src: …]` yet, find the event it is about in THAT workspace's
 * log (read-only handle on `memory/<ws>.db`, so a cite can never point into
 * another workspace):
 *
 *   clues    card numbers (`#902150`, `card 902150`), PR numbers (`PR 988`),
 *            decision ids (`decision 41`) and commit shas named in the line;
 *   window   the line's own date (or the date heading above it) ± 1 day;
 *   pick     the event closest in time to that date. Imported notes
 *            (`note.*`) are never a source: a line must not cite its own copy.
 *
 * Result per line: `[src: card #N · ev E · <event time>]` when an event matched;
 * `[src: card #N · <line date>]` when the card is in the log but nothing fell in
 * the window (the cite checker then shows `newer` if it moved on); `[src: none]`
 * when nothing matched.
 *
 * Apply APPENDS the cite to the item's first line and never deletes or rewrites
 * a word. Before the first change it writes the whole file, untouched, next to it
 * as `<file>.pre-cite-backfill-<UTC stamp>.bak` (the rollback copy). A line that
 * already carries a cite (including `[src: none]`) is left alone, so a second
 * apply changes nothing. Lines inside the derived open-loops block and the
 * server's own journal lines already cite and are skipped the same way.
 *
 * Refusals: an unknown workspace or bot slug, a bot folder that is a symlink or
 * outside the knowledge base, and an apply against a workspace whose log has no
 * events yet (every line would become `[src: none]`; run the backfill first).
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { formatCite, parseCites, type CiteRef } from '../../../../../shared/memory-cite.js'
import { factItems } from '../cite-verify.js'
import { DERIVED_CLOSE, DERIVED_OPEN } from '../derived-notes.js'
import { extractCardRefs } from '../calls/classify.js'
import { openMemoryReader, toMemoryFileRef } from '../store.js'
import { safeToWrite, writeAtomic } from '../../agent-chat/bot-memory.js'
import { noteKbChanged } from '../../kb-semantic/service.js'
import { isoFromDateText, readNoteFile, sampleTitle, workspaceFolder } from './common.js'

export const CITE_BACKFILL_FILES = ['journal.md', 'profile.md', 'open-loops.md'] as const
const BOT_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/
const DAY = 86_400_000

export interface CiteProposal {
  line: number
  /** The line, shortened and redacted (a report never prints raw note text). */
  text: string
  cite: string
  matched: 'event' | 'card' | 'none'
}

export interface CiteFileResult {
  rel: string
  /** Fact lines in the file (outside the derived block). */
  lines: number
  already_cited: number
  proposals: CiteProposal[]
  changed: boolean
  /** Apply only: the rollback copy, relative to the knowledge base. */
  backup?: string
}

export type CiteBackfillResult =
  | { ok: true; dryRun: boolean; bot: string; workspace: string; dir: string; files: CiteFileResult[]; counts: Record<CiteProposal['matched'], number> }
  | { ok: false; reason: string }

export interface CiteBackfillOptions {
  bot: string
  workspace: string
  kbRoot: string
  apply?: boolean
  now?: Date
}

interface EvRow { id: number; occurred_at: string; kind: string; card_id: number | null; decision_id: number | null }

function blankDerivedBlock(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let inside = false
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trimStart()
    if (t.startsWith(DERIVED_OPEN)) inside = true
    if (inside) {
      if (t.startsWith(DERIVED_CLOSE)) inside = false
      lines[i] = ''
    }
  }
  return lines.join('\n')
}

function headingDates(text: string): Array<string | null> {
  const out: Array<string | null> = [null]
  let cur: string | null = null
  for (const line of text.split('\n')) {
    if (/^\s{0,3}#{1,6}\s/.test(line)) cur = isoFromDateText(line)?.iso ?? null
    out.push(cur)
  }
  return out
}

/** What a line names: cards, PRs, decisions, commit shas. */
export function lineClues(text: string): { cards: number[]; prs: number[]; decisions: number[]; shas: string[] } {
  const prs = [...text.matchAll(/\bPR\s*#?(\d{1,7})\b/gi)].map(m => Number(m[1]))
  const decisions = [...text.matchAll(/\bdecision\s*#?(\d{1,9})\b/gi)].map(m => Number(m[1]))
  const shas = [...text.matchAll(/\b([0-9a-f]{7,40})\b/g)].map(m => m[1]).filter(s => /\d/.test(s) && /[a-f]/.test(s))
  const cards = extractCardRefs(text).filter(n => !prs.includes(n) && !decisions.includes(n))
  const uniq = <T>(xs: T[]) => [...new Set(xs)].slice(0, 10)
  return { cards: uniq(cards), prs: uniq(prs), decisions: uniq(decisions), shas: uniq(shas) }
}

/** The event a line is about, or a card-only / no match. Read-only. */
function matchLine(db: Database.Database, text: string, date: { iso: string; precision: 'day' | 'minute' } | null): { refs: CiteRef[]; time: string | null; matched: CiteProposal['matched'] } {
  const c = lineClues(text)
  const where: string[] = []
  const params: unknown[] = []
  const inList = (col: string, xs: number[]) => {
    if (!xs.length) return
    where.push(`${col} IN (${xs.map(() => '?').join(', ')})`)
    params.push(...xs)
  }
  inList('card_id', c.cards)
  inList('decision_id', c.decisions)
  if (c.prs.length) {
    where.push(`json_extract(meta, '$.pr_number') IN (${c.prs.map(() => '?').join(', ')})`)
    params.push(...c.prs)
  }
  for (const sha of c.shas) {
    where.push(`(instr(meta, ?) > 0 OR instr(body, ?) > 0)`)
    params.push(sha, sha)
  }
  if (!where.length) return { refs: [], time: null, matched: 'none' }
  const base = `SELECT id, occurred_at, kind, card_id, decision_id FROM events WHERE kind NOT LIKE 'note.%' AND (${where.join(' OR ')})`
  let row: EvRow | undefined
  if (date) {
    const center = Date.parse(date.iso) + (date.precision === 'day' ? DAY / 2 : 0)
    const from = new Date(Date.parse(date.iso) - DAY).toISOString()
    const to = new Date(Date.parse(date.iso) + (date.precision === 'day' ? 2 * DAY : DAY)).toISOString()
    const rows = db.prepare(`${base} AND occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at, id LIMIT 500`).all(...params, from, to) as EvRow[]
    row = rows.sort((a, b) => Math.abs(Date.parse(a.occurred_at) - center) - Math.abs(Date.parse(b.occurred_at) - center) || a.id - b.id)[0]
  } else {
    row = db.prepare(`${base} ORDER BY occurred_at DESC, id DESC LIMIT 1`).get(...params) as EvRow | undefined
  }
  if (row) {
    const refs: CiteRef[] = []
    if (row.card_id && c.cards.includes(row.card_id)) refs.push({ kind: 'card', id: row.card_id })
    if (row.decision_id && c.decisions.includes(row.decision_id)) refs.push({ kind: 'decision', id: row.decision_id })
    refs.push({ kind: 'event', file: 'workspace', id: row.id })
    return { refs, time: row.occurred_at, matched: 'event' }
  }
  const known = c.cards.filter(id => !!db.prepare(`SELECT 1 FROM events WHERE card_id = ? AND kind NOT LIKE 'note.%' LIMIT 1`).get(id))
  if (known.length) return { refs: known.map(id => ({ kind: 'card', id })), time: date?.iso ?? null, matched: 'card' }
  return { refs: [], time: null, matched: 'none' }
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

export function citeBackfillFor(o: CiteBackfillOptions): CiteBackfillResult {
  const slug = String(o.bot ?? '').toLowerCase()
  if (!BOT_SLUG.test(slug)) return { ok: false, reason: 'invalid bot slug' }
  try { toMemoryFileRef(o.workspace) } catch { return { ok: false, reason: 'invalid workspace' } }
  const ws = workspaceFolder(o.kbRoot, o.workspace)
  if (!ws) return { ok: false, reason: `no knowledge folder for workspace ${o.workspace}` }
  const rel = `${ws.rel}/bots/${slug}`
  const abs = path.join(ws.abs, 'bots', slug)
  try {
    const st = fs.lstatSync(abs)
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'the bot folder is not a plain folder' }
  } catch {
    return { ok: false, reason: `no bot folder ${rel}` }
  }
  const dryRun = !o.apply
  const db = openMemoryReader(toMemoryFileRef(o.workspace))
  try {
    const events = db ? (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n : 0
    if (!dryRun && events === 0) return { ok: false, reason: 'this workspace has no events in its log yet: run the backfill (memory-log-backfill --apply) first' }
    const counts = { event: 0, card: 0, none: 0 }
    const files: CiteFileResult[] = []
    const now = o.now ?? new Date()
    for (const name of CITE_BACKFILL_FILES) {
      const fileAbs = path.join(abs, name)
      if (!fs.existsSync(fileAbs)) continue
      const f = readNoteFile(fileAbs, ws.root, ws.abs)
      if (typeof f === 'string') return { ok: false, reason: `${rel}/${name}: ${f}` }
      const raw = f.text.replace(/\r\n/g, '\n')
      const visible = blankDerivedBlock(raw)
      const headings = headingDates(visible)
      const out: CiteFileResult = { rel: f.rel, lines: 0, already_cited: 0, proposals: [], changed: false }
      for (const item of factItems(visible, 'items')) {
        out.lines++
        if (parseCites(item.text).length) { out.already_cited++; continue }
        const lineDate = isoFromDateText(/^\s*(?:[-*+]|\d+[.)])\s+(?:\*\*|__)?(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?)/.exec(item.text)?.[1])
        const heading = headings[item.line]
        const date = lineDate ?? (heading ? { iso: heading, precision: 'day' as const } : null)
        const m = db ? matchLine(db, item.text, date) : { refs: [], time: null, matched: 'none' as const }
        const cite = formatCite(m.refs, m.refs.length ? m.time : null)
        counts[m.matched]++
        out.proposals.push({ line: item.line, text: sampleTitle(item.text, 120), cite, matched: m.matched })
      }
      if (!dryRun && out.proposals.length) {
        if (!safeToWrite(fileAbs, ws.root)) return { ok: false, reason: `${f.rel} is not safe to write (symlink or outside the knowledge base)` }
        const lines = raw.split('\n')
        for (const p of out.proposals) lines[p.line - 1] = `${lines[p.line - 1].replace(/\s+$/, '')} ${p.cite}`
        const backupAbs = `${fileAbs}.pre-cite-backfill-${stamp(now)}.bak`
        fs.writeFileSync(backupAbs, f.text, { flag: 'wx' }) // the untouched original; never overwrite an older copy
        writeAtomic(fileAbs, lines.join('\n'))
        noteKbChanged(fileAbs)
        out.changed = true
        out.backup = `${f.rel}.pre-cite-backfill-${stamp(now)}.bak`
      }
      files.push(out)
    }
    return { ok: true, dryRun, bot: slug, workspace: o.workspace, dir: rel, files, counts }
  } finally {
    db?.close()
  }
}

/** Plain-text report for the CLI. */
export function formatCiteBackfill(r: CiteBackfillResult): string {
  if (!r.ok) return `not run: ${r.reason}\n`
  const out = [`${r.dryRun ? 'DRY RUN (no file changed)' : 'APPLIED'} · bot ${r.bot} · workspace ${r.workspace} · ${r.dir}`,
    `lines: ${r.counts.event} matched an event, ${r.counts.card} matched a card only, ${r.counts.none} get [src: none]`, '']
  for (const f of r.files) {
    out.push(`${f.rel}: ${f.lines} lines, ${f.already_cited} already cited, ${f.proposals.length} to cite${f.changed ? ` · written (rollback copy: ${f.backup})` : ''}`)
    for (const p of f.proposals) out.push(`  L${p.line} ${p.cite}  ← ${p.text}`)
  }
  return `${out.join('\n')}\n`
}

