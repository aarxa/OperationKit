/**
 * The citation format for notes derived from the event log (obj 902187,
 * docs/design/EVENT-LOG-MEMORY.md §10 "The citation format").
 *
 *   [src: <ref>[ · <ref>…] · <time>]
 *   ref  = card #<id> | ev [r|p]<id> | session <sid> | call [r]<id>[@hh:mm:ss] | decision <id> | pr <n>
 *   time = YYYY-MM-DD HH:MMZ (UTC)
 *
 * plus `[src: none]`, the explicit "no source found" a cite backfill writes (§13 step 4).
 *
 * This file holds the ONE parser (`parseCites`) and formatter (`formatCite`),
 * and the marks the server shows next to a line (`⟨newer: …⟩`). Marks are
 * prompt decoration only: `stripCiteMarks` takes them off again before a note
 * is saved, so a bot that writes its prompt copy back does not store them.
 */

export type CiteFile = 'workspace' | 'restricted' | 'person'

export type CiteRef =
  | { kind: 'card'; id: number }
  | { kind: 'event'; file: CiteFile; id: number }
  | { kind: 'session'; id: string }
  | { kind: 'call'; file: Exclude<CiteFile, 'person'>; id: number; offset_ms: number | null }
  | { kind: 'decision'; id: number }
  | { kind: 'pr'; number: number }

export interface ParsedCite {
  /** The cite as written, brackets included. */
  raw: string
  /** Character offsets of `raw` in the text that was parsed. */
  start: number
  end: number
  refs: CiteRef[]
  /** ISO time (minute precision, UTC) or null when the cite carries none. */
  time: string | null
  /** `[src: none]`: the writer looked and found no source. */
  none: boolean
  /** Parts that did not parse. A cite with errors still counts as a cite; the checker reports them. */
  errors: string[]
}

const FILE_PREFIX: Record<CiteFile, string> = { workspace: '', restricted: 'r', person: 'p' }
const SEP = ' · '

/** `YYYY-MM-DD HH:MMZ` for an ISO time (minute precision, UTC). '' for an unreadable time. */
export function citeTimeText(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN
  if (Number.isNaN(t)) return ''
  return new Date(t).toISOString().slice(0, 16).replace('T', ' ') + 'Z'
}

function hms(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
}

export function formatCiteRef(ref: CiteRef): string {
  switch (ref.kind) {
    case 'card': return `card #${ref.id}`
    case 'event': return `ev ${FILE_PREFIX[ref.file]}${ref.id}`
    case 'session': return `session ${ref.id}`
    case 'call': return `call ${FILE_PREFIX[ref.file]}${ref.id}${ref.offset_ms !== null ? `@${hms(ref.offset_ms)}` : ''}`
    case 'decision': return `decision ${ref.id}`
    case 'pr': return `pr ${ref.number}`
  }
}

/** `[src: card #1 · ev 2 · 2026-12-03 14:02Z]`. An empty ref list is `[src: none]`. */
export function formatCite(refs: CiteRef[], time?: string | null): string {
  if (refs.length === 0) return '[src: none]'
  const parts = refs.map(formatCiteRef)
  const t = citeTimeText(time)
  if (t) parts.push(t)
  return `[src: ${parts.join(SEP)}]`
}

const POS_INT = /^\d{1,15}$/
const toId = (s: string): number | null => {
  if (!POS_INT.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** One ref, or null when it does not parse. */
export function parseCiteRef(part: string): CiteRef | null {
  const p = part.trim().replace(/\s+/g, ' ')
  let m: RegExpExecArray | null
  if ((m = /^card #?(\d+)$/i.exec(p))) { const id = toId(m[1]); return id ? { kind: 'card', id } : null }
  if ((m = /^ev ([rp]?)(\d+)$/i.exec(p))) {
    const id = toId(m[2])
    if (!id) return null
    const f = m[1].toLowerCase()
    return { kind: 'event', file: f === 'r' ? 'restricted' : f === 'p' ? 'person' : 'workspace', id }
  }
  if ((m = /^session ([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/i.exec(p))) return { kind: 'session', id: m[1] }
  if ((m = /^call (r?)(\d+)(?:@(\d{1,2}):(\d{2}):(\d{2}))?$/i.exec(p))) {
    const id = toId(m[2])
    if (!id) return null
    const offset = m[3] !== undefined ? (Number(m[3]) * 3600 + Number(m[4]) * 60 + Number(m[5])) * 1000 : null
    return { kind: 'call', file: m[1] ? 'restricted' : 'workspace', id, offset_ms: offset }
  }
  if ((m = /^decision #?(\d+)$/i.exec(p))) { const id = toId(m[1]); return id ? { kind: 'decision', id } : null }
  if ((m = /^pr #?(\d+)$/i.exec(p))) { const n = toId(m[1]); return n ? { kind: 'pr', number: n } : null }
  return null
}

const TIME_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?Z$/

/** Every `[src: …]` in a text, in order. */
export function parseCites(text: string): ParsedCite[] {
  const out: ParsedCite[] = []
  const re = /\[src:\s*([^\]\n]*)\]/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(String(text ?? '')))) {
    const inner = m[1].trim()
    const cite: ParsedCite = { raw: m[0], start: m.index, end: m.index + m[0].length, refs: [], time: null, none: false, errors: [] }
    if (/^none$/i.test(inner)) {
      cite.none = true
      out.push(cite)
      continue
    }
    for (const part of inner.split(/\s*[·|]\s*/).map(s => s.trim()).filter(Boolean)) {
      const t = TIME_RE.exec(part)
      if (t) {
        const iso = `${t[1]}T${t[2]}:${t[3]}:00.000Z`
        if (Number.isNaN(Date.parse(iso))) cite.errors.push(part)
        else cite.time = iso
        continue
      }
      const ref = parseCiteRef(part)
      if (ref) cite.refs.push(ref)
      else cite.errors.push(part)
    }
    if (cite.refs.length === 0 && !cite.errors.length) cite.errors.push('no source in cite')
    out.push(cite)
  }
  return out
}

// ── Marks (§10 "Checking a note against the log") ──────────────────────────

export const CITE_MARKS = ['ok', 'newer', 'missing', 'uncited', 'unchecked'] as const
export type CiteMark = typeof CITE_MARKS[number]

/**
 * The prompt mark for a line, e.g. `⟨newer: card #902150 is done since 2026-12-04⟩`.
 * '' for `ok` (a clean line carries no mark).
 */
export function renderCiteMark(mark: CiteMark, detail?: string): string {
  if (mark === 'ok') return ''
  const d = String(detail ?? '').replace(/[⟨⟩\n]/g, ' ').replace(/\s+/g, ' ').trim()
  return d ? `⟨${mark}: ${d}⟩` : `⟨${mark}⟩`
}

const MARK_RE = new RegExp(`[ \\t]*⟨(?:${CITE_MARKS.join('|')})(?::[^⟩\\n]*)?⟩`, 'g')

/** Remove server marks from a note (they are prompt decoration and never stored). */
export function stripCiteMarks(text: string): string {
  return String(text ?? '').replace(MARK_RE, '')
}
