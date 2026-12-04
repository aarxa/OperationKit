/**
 * Vault notes → event-log rows (obj 902189, docs/design/EVENT-LOG-MEMORY.md §5
 * "Backfill" and §13). Import only: the note files are read, never changed,
 * moved or deleted, and the knowledge-base location is never set here.
 *
 * What is read, all inside ONE workspace's folder `workspaces/<ws>/`:
 *
 *   bots/<slug>/journal.md, journal-archive/*.md  → `note.journal`, one event per entry
 *   bots/<slug>/profile.md                        → `note.profile`, one per rule line
 *   bots/<slug>/open-loops.md                     → `note.open_loop`, one per loop line
 *   decisions/*.md                                → `note.decision_doc`, one per page
 *
 * Left out on purpose (counted under `skipped`):
 *   - lines inside the derived open-loops block and the server's own cited
 *     journal lines (obj 902187): they were generated FROM the log already;
 *   - `decisions/decision-log.md`: the server renders it from the `decisions`
 *     table, which the decisions ingester (obj 902190) already logs;
 *   - symlinks, files over 2 MB, anything outside the knowledge base.
 *
 * Provenance on every event: `raw_ref = vault:<path>#L<line>`, and
 * `meta.path`, `meta.line`, `meta.workspace`, `meta.dated_by` (line, heading,
 * front_matter, file_name or mtime) and `meta.mtime`.
 *
 * Stable uids, so a re-run adds only what is new:
 *   note lines  `vault:<ws>:<family>:<bot>:<sha of the line with its cites taken off>[:n]`
 *               (journal.md and the archive share the `journal` family, so an
 *               entry the server rolls into the archive is not imported twice,
 *               and a cite the cite backfill adds later does not change the uid)
 *   decisions   `vault:<ws>:decision_doc:<sha of the path>`
 *
 * The workspace is the folder's, never a value inside a note. Card numbers a line
 * names are kept in `meta.card_refs` only when the card lives in THIS workspace;
 * `card_id` stays empty so an imported note never changes what the derived views
 * (§10) read about a card.
 */
import fs from 'fs'
import path from 'path'
import { stripCiteMarks, parseCites } from '../../../../../shared/memory-cite.js'
import type { MemoryEventInput, MemoryEventKind } from '../../../../../shared/memory-log.js'
import { factItems } from '../cite-verify.js'
import { DERIVED_CLOSE, DERIVED_OPEN, citedEventIds } from '../derived-notes.js'
import { extractCardRefs } from '../calls/classify.js'
import type { IngestContext } from '../ingest/core.js'
import {
  bump,
  fmString,
  foldersIn,
  isoFromDateText,
  markdownFilesIn,
  readFrontMatter,
  readNoteFile,
  sha256,
  splitFrontMatter,
  workspaceFolder,
  type NoteFile,
} from './common.js'

export type NoteFamily = 'journal' | 'profile' | 'open_loop' | 'decision_doc'

const KIND: Record<NoteFamily, MemoryEventKind> = {
  journal: 'note.journal',
  profile: 'note.profile',
  open_loop: 'note.open_loop',
  decision_doc: 'note.decision_doc',
}

const BOT_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/
/** Generated from the decisions table (routes/decisions.ts); its rows are logged by the decisions ingester. */
export const GENERATED_DECISION_LOG = 'decision-log.md'
const TITLE_MAX = 200

export interface VaultNotesPlan {
  events: MemoryEventInput[]
  /** Files read. */
  files: number
  skipped: Record<string, number>
}

/** A line's text with its `[src: …]` cites and prompt marks taken off, whitespace folded. The uid is a hash of THIS. */
export function lineKey(text: string): string {
  let t = stripCiteMarks(String(text ?? ''))
  for (const c of parseCites(t).reverse()) t = t.slice(0, c.start) + t.slice(c.end)
  return t.replace(/\s+/g, ' ').trim()
}

/** A journal line the server wrote from the log (obj 902187): `- YYYY-MM-DD HH:MMZ: … [src: … ev N …]`. */
export function isServerJournalLine(text: string): boolean {
  return /^[-*]\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z: /.test(text) && citedEventIds(text).size > 0
}

/** Blank out the derived open-loops block (keeps line numbers). Returns the text and how many item lines were in it. */
function withoutDerivedBlock(text: string): { text: string; hidden: number } {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let inside = false
  let hidden = 0
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimStart().startsWith(DERIVED_OPEN)) { inside = true; lines[i] = ''; continue }
    if (inside && lines[i].trimStart().startsWith(DERIVED_CLOSE)) { inside = false; lines[i] = ''; continue }
    if (inside) {
      if (/^\s{0,3}(?:[-*+]|\d+[.)])\s+\S/.test(lines[i])) hidden++
      lines[i] = ''
    }
  }
  return { text: lines.join('\n'), hidden }
}

/** For each 1-based line, the date of the nearest heading above it that carries one (`## 2026-11-20 …`). */
function headingDates(text: string): Array<string | null> {
  const out: Array<string | null> = [null]
  let cur: string | null = null
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s{0,3}#{1,6}\s/.test(line)) cur = isoFromDateText(line)?.iso ?? null
    out.push(cur)
  }
  return out
}

function oneLine(s: string, max = TITLE_MAX): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function cardRefsHere(text: string, workspace: string, ctx: Pick<IngestContext, 'cardWorkspace'>): number[] {
  return extractCardRefs(text).filter(id => ctx.cardWorkspace(id) === workspace)
}

interface LineSource {
  file: NoteFile
  family: Exclude<NoteFamily, 'decision_doc'>
  bot: string
}

/** One event per fact line of a bot memory file. */
function lineEvents(src: LineSource, workspace: string, ctx: Pick<IngestContext, 'cardWorkspace'>, skipped: Record<string, number>): MemoryEventInput[] {
  const out: MemoryEventInput[] = []
  const seen = new Map<string, number>()
  const { text: visible, hidden } = src.family === 'open_loop' ? withoutDerivedBlock(src.file.text) : { text: src.file.text, hidden: 0 }
  if (hidden) bump(skipped, 'derived_open_loops_line', hidden)
  const headings = headingDates(visible)
  for (const item of factItems(visible, 'items')) {
    if (src.family === 'journal' && isServerJournalLine(item.text)) { bump(skipped, 'server_journal_line'); continue }
    const key = lineKey(item.text)
    if (!key.replace(/^(?:[-*+]|\d+[.)])\s*/, '')) { bump(skipped, 'empty_line'); continue }
    const lineDate = isoFromDateText(/^(?:[-*+]|\d+[.)])\s+(?:\*\*|__)?(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?)/.exec(item.text)?.[1])
    const headingDate = headings[item.line] ?? null
    const when = lineDate
      ? { iso: lineDate.iso, by: 'line', precision: lineDate.precision }
      : headingDate
        ? { iso: headingDate, by: 'heading', precision: 'day' as const }
        : { iso: src.file.mtime, by: 'mtime', precision: 'file' as const }
    const base = `vault:${workspace}:${src.family}:${src.bot}:${sha256(key).slice(0, 24)}`
    // The nth copy of a line in ONE file gets `:n`. The same entry in journal.md and an archive
    // month (a roll-over copy) gets the same uid, so it is one event (deduped by the caller).
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    const uid = n > 1 ? `${base}:${n}` : base
    out.push({
      uid,
      occurred_at: when.iso,
      kind: KIND[src.family],
      actor_type: 'bot',
      actor: `bot:${src.bot}`,
      title: oneLine(key.replace(/^(?:[-*+]|\d+[.)])\s+/, '')),
      body: stripCiteMarks(item.text),
      raw_ref: `vault:${src.file.rel}#L${item.line}`,
      meta: {
        imported_by: 'vault-backfill',
        note: src.family,
        bot: src.bot,
        workspace,
        path: src.file.rel,
        line: item.line,
        dated_by: when.by,
        date_precision: when.precision,
        mtime: src.file.mtime,
        card_refs: cardRefsHere(item.text, workspace, ctx),
      },
    })
  }
  return out
}

function decisionDocEvent(file: NoteFile, workspace: string, ctx: Pick<IngestContext, 'cardWorkspace'>): MemoryEventInput {
  const { front, body } = splitFrontMatter(file.text)
  const fm = readFrontMatter(front)
  const h1 = /^#\s+(.+)$/m.exec(body)?.[1]
  const name = path.posix.basename(file.rel, '.md')
  const title = oneLine(fmString(fm, 'title') ?? h1 ?? name)
  const fromFront = isoFromDateText(fmString(fm, 'date') ?? fmString(fm, 'created'))
  const fromName = isoFromDateText(/^(\d{4}-\d{2}-\d{2})/.exec(name)?.[1])
  const when = fromFront ? { iso: fromFront.iso, by: 'front_matter' } : fromName ? { iso: fromName.iso, by: 'file_name' } : { iso: file.mtime, by: 'mtime' }
  const objective = Number(fmString(fm, 'objective') ?? fmString(fm, 'card') ?? NaN)
  const author = Number.isSafeInteger(objective) && objective > 0 && ctx.cardWorkspace(objective) === workspace ? objective : null
  return {
    uid: `vault:${workspace}:decision_doc:${sha256(file.rel).slice(0, 32)}`,
    occurred_at: when.iso,
    kind: 'note.decision_doc',
    actor_type: author ? 'worker' : 'system',
    actor: author ? `card:${author}` : 'vault-backfill',
    title,
    body: file.text,
    raw_ref: `vault:${file.rel}`,
    meta: {
      imported_by: 'vault-backfill',
      note: 'decision_doc',
      workspace,
      path: file.rel,
      line: 1,
      dated_by: when.by,
      mtime: file.mtime,
      card_refs: cardRefsHere(`${title}\n${body}`, workspace, ctx).slice(0, 20),
    },
  }
}

/**
 * Plan the note events of one workspace. Reads only `workspaces/<ws>/` of the
 * knowledge base at `kbRoot`; writes nothing.
 */
export function planVaultNotes(workspace: string, kbRoot: string, ctx: Pick<IngestContext, 'cardWorkspace'>): VaultNotesPlan {
  const plan: VaultNotesPlan = { events: [], files: 0, skipped: {} }
  const ws = workspaceFolder(kbRoot, workspace)
  if (!ws) { bump(plan.skipped, 'no_workspace_folder'); return plan }
  const read = (abs: string): NoteFile | null => {
    const f = readNoteFile(abs, ws.root, ws.abs)
    if (typeof f === 'string') { bump(plan.skipped, `file_${f}`); return null }
    plan.files++
    return f
  }

  const uids = new Set<string>()
  const botsDir = path.join(ws.abs, 'bots')
  for (const bot of foldersIn(botsDir)) {
    if (!BOT_SLUG.test(bot)) { bump(plan.skipped, 'bad_bot_folder'); continue }
    const dir = path.join(botsDir, bot)
    const journals = [path.join(dir, 'journal.md'), ...markdownFilesIn(path.join(dir, 'journal-archive'))]
    const sources: Array<{ abs: string; family: LineSource['family'] }> = [
      ...journals.map(abs => ({ abs, family: 'journal' as const })),
      { abs: path.join(dir, 'profile.md'), family: 'profile' },
      { abs: path.join(dir, 'open-loops.md'), family: 'open_loop' },
    ]
    for (const s of sources) {
      if (!present(s.abs)) continue
      const file = read(s.abs)
      if (!file) continue
      for (const ev of lineEvents({ file, family: s.family, bot }, workspace, ctx, plan.skipped)) {
        if (uids.has(ev.uid)) { bump(plan.skipped, 'duplicate_entry'); continue }
        uids.add(ev.uid)
        plan.events.push(ev)
      }
    }
  }

  for (const abs of markdownFilesIn(path.join(ws.abs, 'decisions'))) {
    if (path.basename(abs).toLowerCase() === GENERATED_DECISION_LOG) { bump(plan.skipped, 'generated_decision_log'); continue }
    const file = read(abs)
    if (!file) continue
    plan.events.push(decisionDocEvent(file, workspace, ctx))
  }
  return plan
}

function present(abs: string): boolean {
  try { fs.lstatSync(abs); return true } catch { return false }
}
