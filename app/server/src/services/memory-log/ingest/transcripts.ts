/**
 * Session transcript tailer (obj 902181, EVENT-LOG-MEMORY.md §5 "transcripts").
 *
 * Tails `${TRANSCRIPT_DIR}/<sessionId>.jsonl`: the CLI stream-json lines plus
 * the server's own lines (`prompt`, `followup`, `warning`, `chain_reset`). The
 * cursor is one `memory_ingest_cursors` row per file (`transcript:<sid>`, value
 * = byte offset just past the last COMPLETE line read). A partial last line is
 * left for the next tick. A line that is not JSON is counted (`skipped`,
 * `last_skip_reason = unparseable_line`), never dropped silently.
 *
 * Workspace = the card the session belongs to (`cc-<card>-…`). A transcript with
 * no card, or whose card is gone, is skipped whole and counted.
 *
 * uid = `transcript:<sid>:<byte offset of the line>[:<part>]`, so a re-read
 * after a crash writes nothing twice.
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { RULE_RANK, type MemoryActorType, type MemoryEventInput, type RuleAuthor } from '../../../../../shared/memory-log.js'
import {
  StorageFailure,
  advanceCursor,
  cardIdFromSessionId,
  makeContext,
  noteSourceFailure,
  writeRouted,
  wsFile,
  type IngestContext,
  type Routed,
} from './core.js'
import { headTail } from './sources-ops.js'

/** Bytes read across ALL transcripts in one tick (keeps a tick short). */
export const TRANSCRIPT_BYTES_PER_TICK = 4 * 1024 * 1024
/** A single line longer than this is skipped (counted), not read into memory. */
const MAX_LINE_BYTES = 16 * 1024 * 1024
const SID_RE = /^[A-Za-z0-9._-]{1,200}$/

type Line = Record<string, unknown>

function textOf(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) {
    return v.map(p => (p && typeof p === 'object' && typeof (p as Line).text === 'string' ? (p as Line).text as string : typeof p === 'string' ? p : '')).filter(Boolean).join('\n')
  }
  if (v && typeof v === 'object') return JSON.stringify(v)
  return ''
}

function senderActor(sender: unknown): { actor: string; type: MemoryActorType; stamp: Record<string, unknown> } {
  const s = sender && typeof sender === 'object' ? sender as Line : null
  if (!s) return { actor: 'unknown-sender', type: 'system', stamp: {} }
  const kind = String(s.kind ?? '')
  const username = typeof s.username === 'string' ? s.username : null
  const label = typeof s.label === 'string' ? s.label : 'unknown'
  const verified = s.verified === true
  // obj 902190: who typed it, ranked like a rule (only a VERIFIED owner stamp is the owner, rank 1).
  const author: RuleAuthor = kind === 'owner' && verified ? 'owner' : kind === 'member' && verified ? 'member' : kind === 'agent' || kind === 'delegated' || kind === 'api' ? 'bot' : 'system'
  const stamp = { sender_kind: kind, verified, sender_label: label, author, rank: RULE_RANK[author], ...(author === 'owner' ? { author_basis: 'verified_owner_message' } : {}) }
  if (kind === 'owner' || kind === 'member') return { actor: `user:${username ?? label}`, type: 'person', stamp }
  if (kind === 'agent' || kind === 'delegated') return { actor: `agent:${label}`, type: 'bot', stamp }
  if (kind === 'api') return { actor: `api:${label}`, type: 'external', stamp }
  return { actor: `system:${label}`, type: 'system', stamp }
}

/**
 * One transcript line → events. `base` carries the session/card refs and the
 * uid prefix; `at` is the line's own timestamp, else the last one seen.
 */
export function mapTranscriptLine(
  line: Line,
  ctx: { sid: string; cardId: number; at: string; uid: string; rawRef: string; workerType: MemoryActorType; timeApprox: boolean },
): MemoryEventInput[] {
  const base = {
    occurred_at: ctx.at,
    card_id: ctx.cardId,
    session_id: ctx.sid,
    raw_ref: ctx.rawRef,
  }
  const meta = (extra: Record<string, unknown>) => ({ source: 'transcript', ...(ctx.timeApprox ? { time_approx: true } : {}), ...extra })
  const worker = { actor_type: ctx.workerType, actor: ctx.sid }
  switch (line.type) {
    case 'prompt':
      return [{ ...base, uid: ctx.uid, kind: 'session.prompt', actor_type: 'system', actor: 'server', title: String(line.title ?? 'Session brief'), body: String(line.text ?? ''), meta: meta({}) }]
    case 'followup': {
      const who = senderActor(line.sender)
      return [{ ...base, uid: ctx.uid, kind: 'session.followup', actor_type: who.type, actor: who.actor, title: `Message to the session${line.queued ? ' (queued)' : ''}`, body: String(line.text ?? ''), meta: meta({ ...who.stamp, queued: line.queued === true }) }]
    }
    case 'warning':
      return [{ ...base, uid: ctx.uid, kind: 'session.warning', actor_type: 'system', actor: 'server', title: 'Session warning', body: String(line.text ?? ''), meta: meta({}) }]
    case 'chain_reset':
      return [{ ...base, uid: ctx.uid, kind: 'session.chain_reset', actor_type: 'system', actor: 'server', title: 'Session history reset (fresh start)', body: textOf(line.text ?? line.summary ?? ''), meta: meta({ reason: typeof line.reason === 'string' ? line.reason : null }) }]
    case 'result':
      return [{
        ...base, uid: ctx.uid, kind: 'session.end', ...worker,
        title: `Session ended${line.is_error ? ' with an error' : ''}${typeof line.subtype === 'string' ? ` (${line.subtype})` : ''}`,
        body: textOf(line.result),
        meta: meta({ subtype: line.subtype ?? null, is_error: line.is_error === true, num_turns: line.num_turns ?? null, duration_ms: line.duration_ms ?? null, cost_usd: line.total_cost_usd ?? null }),
      }]
    case 'assistant': {
      const content = (line.message as Line | undefined)?.content
      if (!Array.isArray(content)) return []
      const out: MemoryEventInput[] = []
      const text = content.filter(p => (p as Line)?.type === 'text').map(p => String((p as Line).text ?? '')).join('\n').trim()
      if (text) out.push({ ...base, uid: `${ctx.uid}:text`, kind: 'session.assistant', ...worker, title: 'Model text', body: text, meta: meta({}) })
      content.forEach((p, i) => {
        const part = p as Line
        if (part?.type !== 'tool_use') return
        const name = String(part.name ?? 'tool')
        out.push({ ...base, uid: `${ctx.uid}:tu${i}`, kind: 'session.tool_call', ...worker, title: `Tool ${name}`, body: headTail(JSON.stringify(part.input ?? {})), meta: meta({ tool: name, tool_use_id: part.id ?? null }) })
      })
      return out
    }
    case 'user': {
      const content = (line.message as Line | undefined)?.content
      if (!Array.isArray(content)) return []
      const out: MemoryEventInput[] = []
      content.forEach((p, i) => {
        const part = p as Line
        if (part?.type !== 'tool_result') return
        out.push({ ...base, uid: `${ctx.uid}:tr${i}`, kind: 'session.tool_result', ...worker, title: `Tool result${part.is_error ? ' (error)' : ''}`, body: textOf(part.content), meta: meta({ tool_use_id: part.tool_use_id ?? null, is_error: part.is_error === true }) })
      })
      return out
    }
    default:
      return []
  }
}

export interface TranscriptRun { files: number; lines: number; written: number; skipped: number; errors: number; failed: number; bytes: number }

/** Read where every transcript cursor stands (one query per tick, not one per file). */
function transcriptCursors(db: Database.Database): Map<string, number> {
  const rows = db.prepare(`SELECT source, cursor FROM memory_ingest_cursors WHERE source LIKE 'transcript:%'`).all() as Array<{ source: string; cursor: string }>
  return new Map(rows.map(r => [r.source.slice('transcript:'.length), Number(r.cursor) || 0]))
}

function readSlice(file: string, start: number, len: number): Buffer {
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(len)
    const n = fs.readSync(fd, buf, 0, len, start)
    return buf.subarray(0, n)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * One pass over the transcript folder. Files with nothing new cost one stat.
 * Never throws: failures are recorded on the file's cursor row.
 */
export function runTranscriptIngest(db: Database.Database, opts: { dir: string; bytesBudget?: number; ctx?: IngestContext }): TranscriptRun {
  const run: TranscriptRun = { files: 0, lines: 0, written: 0, skipped: 0, errors: 0, failed: 0, bytes: 0 }
  let names: string[]
  try {
    names = fs.readdirSync(opts.dir).filter(n => n.endsWith('.jsonl'))
  } catch {
    return run
  }
  const ctx = opts.ctx ?? makeContext(db)
  const cursors = transcriptCursors(db)
  let budget = opts.bytesBudget ?? TRANSCRIPT_BYTES_PER_TICK
  // Files with something new, NEWEST first: a live session is never stuck behind
  // the backfill of old transcripts (they use whatever budget is left).
  const pending: Array<{ sid: string; file: string; st: fs.Stats; offset: number }> = []
  for (const name of names) {
    const sid = name.slice(0, -'.jsonl'.length)
    if (!SID_RE.test(sid)) continue
    const file = path.join(opts.dir, name)
    let st: fs.Stats
    try { st = fs.statSync(file) } catch { continue }
    if (!st.isFile()) continue
    const offset = cursors.get(sid) ?? 0
    if (st.size > offset) pending.push({ sid, file, st, offset })
  }
  pending.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs || a.sid.localeCompare(b.sid))
  for (const { sid, file, st, offset } of pending) {
    if (budget <= 0) break
    const source = `transcript:${sid}`
    run.files++
    const cardId = cardIdFromSessionId(sid)
    const ws = ctx.cardWorkspace(cardId)
    if (!cardId || !ws) {
      // Not a card session (or its card is gone): skip the whole file, counted.
      advanceCursor(db, source, String(st.size), { rows: 0, written: 0, skipped: 1, errors: 0, skipReason: cardId ? 'no_workspace' : 'no_card' })
      run.skipped++
      continue
    }
    try {
      let want = Math.min(st.size - offset, budget)
      let chunk = readSlice(file, offset, want)
      let lastNl = chunk.lastIndexOf(0x0a)
      if (lastNl < 0 && want < st.size - offset) {
        // One line longer than the budget: read on to its end (bounded).
        want = Math.min(st.size - offset, MAX_LINE_BYTES)
        chunk = readSlice(file, offset, want)
        lastNl = chunk.lastIndexOf(0x0a)
      }
      if (lastNl < 0) {
        if (want >= MAX_LINE_BYTES) {
          advanceCursor(db, source, String(offset + want), { rows: 1, written: 0, skipped: 1, errors: 0, skipReason: 'line_too_long' })
          run.skipped++
        }
        continue // a partial line: wait for its newline
      }
      const used = chunk.subarray(0, lastNl + 1)
      budget -= used.length
      run.bytes += used.length
      const workerType: MemoryActorType = /^cc-review-/.test(sid) ? 'reviewer' : 'worker'
      const routed: Routed[] = []
      let lastAt: string | null = null
      let skipped = 0
      let lines = 0
      let pos = 0
      while (pos < used.length) {
        const nl = used.indexOf(0x0a, pos)
        const end = nl < 0 ? used.length : nl
        const lineOffset = offset + pos
        const raw = used.subarray(pos, end).toString('utf8').trim()
        pos = end + 1
        if (!raw) continue
        lines++
        let line: Line
        try {
          const v = JSON.parse(raw)
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object')
          line = v as Line
        } catch {
          skipped++
          continue
        }
        const own = typeof line.timestamp === 'string' && !Number.isNaN(Date.parse(line.timestamp)) ? new Date(line.timestamp).toISOString() : null
        if (own) lastAt = own
        const at = own ?? lastAt ?? st.mtime.toISOString()
        for (const event of mapTranscriptLine(line, { sid, cardId, at, uid: `transcript:${sid}:${lineOffset}`, rawRef: `transcript:${sid}.jsonl@${lineOffset}`, workerType, timeApprox: !own })) {
          routed.push({ file: wsFile(ws), event: { ...event, meta: { ...(event.meta ?? {}), workspace: ws } } })
        }
      }
      const w = writeRouted(db, source, routed)
      advanceCursor(db, source, String(offset + used.length), { rows: lines, written: w.written, skipped, errors: w.errors, skipReason: skipped ? 'unparseable_line' : null })
      run.lines += lines
      run.written += w.written
      run.skipped += skipped
      run.errors += w.errors
    } catch (err) {
      run.failed++
      noteSourceFailure(db, source, err instanceof StorageFailure ? err.cause : err)
    }
  }
  return run
}
