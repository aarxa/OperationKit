/**
 * Shared pieces of the event-log backfill (obj 902189, docs/design/EVENT-LOG-MEMORY.md
 * §5 "Backfill", §6 "Vault backfill", §13 step 4).
 *
 * Every backfill source builds a PLAN first: the events (or calls) it would
 * write to ONE workspace's memory file, each with a stable uid. A dry run
 * reports the plan and writes nothing; an apply hands the same plan to the one
 * writer (`writeRouted` → `appendEvents`, or `ingestCall` → `appendCall`),
 * which redacts every string and ignores a uid it already has. So a second
 * apply writes zero rows, and only a truly new note line, file or row is added.
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type { MemoryEventInput } from '../../../../../shared/memory-log.js'
import { redactForLog, toMemoryFileRef, withMemoryReader } from '../store.js'

export const sha256 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex')

/** One line of a dry-run sample: what would be stored, already redacted (a dry run never prints raw note text). */
export interface SampleEvent {
  uid: string
  kind: string
  occurred_at: string
  title: string
  raw_ref: string | null
}

export interface SourceReport {
  source: string
  /** Events (or calls) the source maps to this workspace. */
  planned: number
  /** Of those, how many the memory file does not hold yet (what an apply would add). */
  new: number
  /** Already in the log (same uid). */
  existing: number
  /** Characters of title + body + meta of the NEW items (a size estimate, before caps). */
  bytes: number
  /** Rows / lines / files left out, by reason. */
  skipped: Record<string, number>
  /** Files read (vault sources) or rows read (table sources). */
  read: number
  /** Apply only. */
  written?: number
  errors?: number
  /** Set when the source did not run at all (e.g. a switch is off). */
  refused?: string
  sample: SampleEvent[]
}

export function emptyReport(source: string): SourceReport {
  return { source, planned: 0, new: 0, existing: 0, bytes: 0, skipped: {}, read: 0, sample: [] }
}

export function bump(skipped: Record<string, number>, reason: string, n = 1): void {
  skipped[reason] = (skipped[reason] ?? 0) + n
}

export function eventBytes(ev: MemoryEventInput): number {
  return (ev.title ?? '').length + (ev.body ?? '').length + JSON.stringify(ev.meta ?? {}).length
}

/** A short, REDACTED one-liner for the dry-run sample. */
export function sampleTitle(text: string, max = 140): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  let clean: string
  try {
    clean = redactForLog(flat).text
  } catch {
    clean = '[not shown: the redactor refused this text]'
  }
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export function toSample(ev: MemoryEventInput): SampleEvent {
  return { uid: ev.uid, kind: ev.kind, occurred_at: ev.occurred_at, title: sampleTitle(ev.title || ev.body || ''), raw_ref: ev.raw_ref ?? null }
}

/** The uids among `uids` that this workspace's memory file already holds (read-only handle). */
export function existingEventUids(workspace: string, uids: string[]): Set<string> {
  if (uids.length === 0) return new Set()
  return withMemoryReader(toMemoryFileRef(workspace), db => {
    const q = db.prepare('SELECT 1 FROM events WHERE uid = ?')
    return new Set(uids.filter(u => !!q.get(u)))
  }, new Set<string>())
}

// ── Reading the knowledge base safely ──────────────────────────────────────

/** Files bigger than this are skipped (counted), never read. */
export const MAX_NOTE_BYTES = 2 * 1024 * 1024

/**
 * `<kbRoot>/workspaces/<ws>` as a real folder inside the knowledge base, or null.
 * The workspace slug was checked by the caller; a symlinked workspace folder is refused.
 */
export function workspaceFolder(kbRoot: string, workspace: string): { abs: string; rel: string; root: string } | null {
  try {
    const root = fs.realpathSync(path.resolve(kbRoot))
    const rel = `workspaces/${workspace}`
    const abs = path.join(root, rel)
    const st = fs.lstatSync(abs)
    if (!st.isDirectory() || st.isSymbolicLink()) return null
    const real = fs.realpathSync(abs)
    const inRoot = path.relative(root, real)
    if (!inRoot || inRoot.startsWith('..') || path.isAbsolute(inRoot)) return null
    return { abs: real, rel, root }
  } catch {
    return null
  }
}

export interface NoteFile {
  abs: string
  /** Relative to the knowledge-base root, forward slashes. */
  rel: string
  mtime: string
  text: string
}

/**
 * Read one note file: a plain file (not a symlink), whose real path is inside
 * the knowledge base AND inside `within` (the workspace folder), under the size
 * cap. Returns a reason string instead of throwing.
 */
export function readNoteFile(abs: string, root: string, within: string = root): NoteFile | string {
  try {
    const st = fs.lstatSync(abs)
    if (st.isSymbolicLink()) return 'symlink'
    if (!st.isFile()) return 'not_a_file'
    if (st.size > MAX_NOTE_BYTES) return 'too_large'
    const real = fs.realpathSync(abs)
    const rel = path.relative(root, real)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return 'outside_knowledge_base'
    const inWs = path.relative(within, real)
    if (!inWs || inWs.startsWith('..') || path.isAbsolute(inWs)) return 'outside_workspace_folder'
    return { abs, rel: rel.split(path.sep).join('/'), mtime: st.mtime.toISOString(), text: fs.readFileSync(abs, 'utf8') }
  } catch {
    return 'unreadable'
  }
}

/** Plain `.md` files directly in `dir` (no symlinks, sorted). Missing folder = []. */
export function markdownFilesIn(dir: string): string[] {
  try {
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return []
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isFile() && d.name.toLowerCase().endsWith('.md'))
      .map(d => path.join(dir, d.name))
      .sort()
  } catch {
    return []
  }
}

/** Sub-folders of `dir` (no symlinks, sorted). */
export function foldersIn(dir: string): string[] {
  try {
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return []
    return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
  } catch {
    return []
  }
}

// ── Dates ──────────────────────────────────────────────────────────────────

const DATE_TIME = /(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2}))?/

/** `2026-12-03` / `2026-12-03 14:02` / `2026-12-03T14:02` → ISO UTC (as written, read as UTC). Null when not a real date. */
export function isoFromDateText(text: string | null | undefined): { iso: string; precision: 'day' | 'minute' } | null {
  const m = DATE_TIME.exec(String(text ?? ''))
  if (!m) return null
  const precision = m[2] !== undefined ? 'minute' : 'day'
  const iso = `${m[1]}T${m[2] ?? '00'}:${m[3] ?? '00'}:00.000Z`
  const t = Date.parse(iso)
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== m[1]) return null
  return { iso: new Date(t).toISOString(), precision }
}

/** Split YAML-ish front matter off a note. Returns the raw block (no fences) and the body with its line offset. */
export function splitFrontMatter(text: string): { front: string | null; body: string; bodyLine: number } {
  const t = String(text ?? '').replace(/\r\n/g, '\n')
  if (!t.startsWith('---\n')) return { front: null, body: t, bodyLine: 1 }
  const end = t.indexOf('\n---', 4)
  if (end < 0) return { front: null, body: t, bodyLine: 1 }
  const after = t.indexOf('\n', end + 4)
  const body = after < 0 ? '' : t.slice(after + 1)
  const front = t.slice(4, end)
  return { front, body, bodyLine: front.split('\n').length + 3 }
}

/**
 * The few front-matter fields the backfill reads: `key: value` lines and
 * `key:` followed by `  - item` lines. No YAML library: a note's front matter
 * is untrusted text, and this reader cannot execute or expand anything.
 */
export function readFrontMatter(front: string | null): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  if (!front) return out
  let listKey: string | null = null
  for (const raw of front.split('\n').slice(0, 500)) {
    const item = /^\s+-\s+(.*)$/.exec(raw)
    if (item && listKey) {
      const v = unquote(item[1])
      if (v) (out[listKey] as string[]).push(v)
      continue
    }
    const kv = /^([A-Za-z_][\w-]{0,63}):\s*(.*)$/.exec(raw)
    if (!kv) { listKey = null; continue }
    const value = kv[2].trim()
    if (value === '') {
      listKey = kv[1]
      out[listKey] = []
    } else {
      listKey = null
      out[kv[1]] = unquote(value)
    }
  }
  return out
}

function unquote(v: string): string {
  const s = v.trim().slice(0, 2000)
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).replace(/\\"/g, '"')
  }
  return s
}

export function fmString(fm: Record<string, string | string[]>, key: string): string | null {
  const v = fm[key]
  return typeof v === 'string' && v.trim() ? v.trim() : null
}
