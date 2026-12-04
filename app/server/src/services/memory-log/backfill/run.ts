/**
 * The event-log backfill (obj 902189, docs/design/EVENT-LOG-MEMORY.md §5 "Backfill",
 * §6 "Vault backfill"): one workspace at a time, DRY RUN unless `apply`.
 *
 *   history   the board tables the live ingesters read (objective_events, audits,
 *             activity_log, session_starts, runs, deploys, decisions, …), from
 *             their first row, only the events that go to this workspace's file;
 *   notes     the workspace's vault notes: bot journal / profile / open-loops lines
 *             and decision pages (vault-notes.ts);
 *   meetings  the workspace's vault meeting notes, as calls (vault-meetings.ts).
 *
 * Dry run: every source builds its plan, checks which uids the memory file already
 * holds (read-only handle), and reports counts, sizes and a REDACTED sample. Nothing
 * is written, no memory file is created, no cursor moves.
 *
 * Apply: refused unless the event log is switched on (`memory_log_enabled = '1'`,
 * §13 step 1); meetings also need `memory_call_ingest_enabled = '1'`. Writes go
 * through the one writer (redaction, uid idempotency, workspace file only), so a
 * second apply writes nothing new. The vault is only read: no note is changed,
 * moved or deleted, and the knowledge-base location is whatever the caller passes
 * (`kbRoot`, default `knowledgeBaseRoot()`); it is never set here.
 */
import type Database from 'better-sqlite3'
import { getDb } from '../../../db/index.js'
import { knowledgeBaseRoot } from '../../../lib/knowledge-base-root.js'
import { makeContext, validWorkspace, writeRouted, wsFile, type IngestContext } from '../ingest/core.js'
import { TABLE_INGESTERS } from '../ingest/tick.js'
import { memoryLogEnabled } from '../ingest/settings.js'
import { callIngestEnabled } from '../calls/directory.js'
import { findExistingCall, ingestCall } from '../calls/ingest.js'
import { bump, emptyReport, eventBytes, existingEventUids, toSample, type SourceReport } from './common.js'
import { walkHistorySource } from './history.js'
import { planVaultNotes } from './vault-notes.js'
import { planVaultMeetings, type GranolaFetcher } from './vault-meetings.js'

export const BACKFILL_SOURCES = ['history', 'notes', 'meetings'] as const
export type BackfillSource = typeof BACKFILL_SOURCES[number]

export interface BackfillOptions {
  workspace: string
  /** Default: all three. */
  sources?: BackfillSource[]
  /** Default false = dry run. */
  apply?: boolean
  /** The knowledge base to read notes from (a fixture or a copy in tests). Default: this install's. */
  kbRoot?: string
  db?: Database.Database
  /** Sample lines per source in the report. Default 5. */
  sampleSize?: number
  /** Only these table ingesters (by source name) for `history`. */
  historySources?: string[]
  /** Bound on rows read per table (report says when it stopped). */
  maxRows?: number
  /** Look meeting notes up in the Granola API first (§6: the API wins when it still has the note). */
  granola?: GranolaFetcher | null
}

export interface BackfillReport {
  workspace: string
  mode: 'dry_run' | 'apply'
  /** The whole run did not happen (bad workspace, apply while the log is off). */
  refused?: string
  sources: SourceReport[]
}

function addSample(rep: SourceReport, n: number, items: Array<Parameters<typeof toSample>[0]>): void {
  for (const ev of items) {
    if (rep.sample.length >= n) return
    rep.sample.push(toSample(ev))
  }
}

function historyReports(db: Database.Database, ws: string, ctx: IngestContext, o: BackfillOptions, apply: boolean, sampleSize: number): SourceReport[] {
  const out: SourceReport[] = []
  const only = o.historySources?.length ? new Set(o.historySources) : null
  for (const ing of TABLE_INGESTERS) {
    if (only && !only.has(ing.source)) continue
    const rep = emptyReport(`history:${ing.source}`)
    const walk = walkHistorySource(db, ing, ws, ctx, events => {
      const have = existingEventUids(ws, events.map(e => e.uid))
      const fresh = events.filter(e => !have.has(e.uid))
      rep.planned += events.length
      rep.existing += events.length - fresh.length
      rep.new += fresh.length
      rep.bytes += fresh.reduce((n, e) => n + eventBytes(e), 0)
      addSample(rep, sampleSize, fresh)
      if (apply && fresh.length) {
        const w = writeRouted(db, `backfill:${ing.source}`, fresh.map(event => ({ file: wsFile(ws), event })))
        rep.written = (rep.written ?? 0) + w.written
        rep.errors = (rep.errors ?? 0) + w.errors
      }
    }, { maxRows: o.maxRows })
    rep.read = walk.rows
    rep.skipped = walk.skipped
    out.push(rep)
  }
  return out
}

function notesReport(db: Database.Database, ws: string, ctx: IngestContext, kbRoot: string, apply: boolean, sampleSize: number): SourceReport {
  const rep = emptyReport('notes')
  const plan = planVaultNotes(ws, kbRoot, ctx)
  rep.read = plan.files
  rep.skipped = plan.skipped
  const have = existingEventUids(ws, plan.events.map(e => e.uid))
  const fresh = plan.events.filter(e => !have.has(e.uid))
  rep.planned = plan.events.length
  rep.existing = plan.events.length - fresh.length
  rep.new = fresh.length
  rep.bytes = fresh.reduce((n, e) => n + eventBytes(e), 0)
  addSample(rep, sampleSize, fresh)
  if (apply && fresh.length) {
    const w = writeRouted(db, 'backfill:notes', fresh.map(event => ({ file: wsFile(ws), event })))
    rep.written = w.written
    rep.errors = w.errors
  } else if (apply) {
    rep.written = 0
    rep.errors = 0
  }
  return rep
}

async function meetingsReport(db: Database.Database, ws: string, kbRoot: string, o: BackfillOptions, apply: boolean, sampleSize: number): Promise<SourceReport> {
  const rep = emptyReport('meetings')
  if (apply && !callIngestEnabled(db)) {
    rep.refused = 'call ingest is off (settings.memory_call_ingest_enabled); nothing written for meetings'
    return rep
  }
  const plan = await planVaultMeetings(ws, kbRoot, { granola: o.granola })
  rep.read = plan.files
  rep.skipped = plan.skipped
  rep.planned = plan.calls.length
  for (const p of plan.calls) {
    if (findExistingCall(ws, p.call.uid)) { rep.existing++; continue }
    rep.new++
    rep.bytes += p.call.title.length + p.call.segments.reduce((n, s) => n + s.text.length, 0)
    if (rep.sample.length < sampleSize) {
      rep.sample.push(toSample({ uid: p.call.uid, kind: 'call.recorded', occurred_at: p.call.started_at, actor_type: 'system', title: p.call.title, raw_ref: `vault:${p.rel}` }))
    }
    if (!apply) continue
    const r = ingestCall(ws, p.call, { db, ingestedBy: 'vault-backfill', headerMeta: p.headerMeta })
    if (r.ok && r.outcome === 'ingested') rep.written = (rep.written ?? 0) + 1
    else if (!r.ok) {
      rep.errors = (rep.errors ?? 0) + 1
      bump(rep.skipped, `error_${r.code}`)
    }
  }
  if (apply) {
    rep.written ??= 0
    rep.errors ??= 0
  }
  return rep
}

export async function runBackfill(o: BackfillOptions): Promise<BackfillReport> {
  const apply = !!o.apply
  const report: BackfillReport = { workspace: String(o.workspace ?? ''), mode: apply ? 'apply' : 'dry_run', sources: [] }
  const db = o.db ?? getDb()
  const ctx = makeContext(db)
  const ws = validWorkspace(o.workspace) ? ctx.knownWorkspace(o.workspace) : null
  if (!ws) { report.refused = 'unknown or invalid workspace'; return report }
  if (apply && !memoryLogEnabled(db)) {
    report.refused = 'the event log is off (settings.memory_log_enabled); run without --apply for a dry run'
    return report
  }
  const sources = o.sources?.length ? o.sources : [...BACKFILL_SOURCES]
  const kbRoot = o.kbRoot ?? knowledgeBaseRoot()
  const sampleSize = Math.max(0, o.sampleSize ?? 5)
  // §5 order: oldest history first, then notes, then calls.
  if (sources.includes('history')) report.sources.push(...historyReports(db, ws, ctx, o, apply, sampleSize))
  if (sources.includes('notes')) report.sources.push(notesReport(db, ws, ctx, kbRoot, apply, sampleSize))
  if (sources.includes('meetings')) report.sources.push(await meetingsReport(db, ws, kbRoot, o, apply, sampleSize))
  return report
}

/** Plain-text report for the CLI. */
export function formatBackfillReport(r: BackfillReport): string {
  const head = `${r.mode === 'apply' ? 'APPLY' : 'DRY RUN (nothing written)'} · workspace ${r.workspace}`
  if (r.refused) return `${head}\nrefused: ${r.refused}\n`
  const lines = [head, '']
  let planned = 0, fresh = 0, written = 0
  for (const s of r.sources) {
    planned += s.planned
    fresh += s.new
    written += s.written ?? 0
    const skipped = Object.entries(s.skipped).map(([k, v]) => `${k} ${v}`).join(', ')
    lines.push(`${s.source}: read ${s.read}, planned ${s.planned}, new ${s.new}, already in log ${s.existing}, ~${s.bytes} chars` +
      (s.written !== undefined ? `, written ${s.written}, errors ${s.errors ?? 0}` : '') +
      (skipped ? ` · skipped: ${skipped}` : '') + (s.refused ? ` · refused: ${s.refused}` : ''))
    for (const e of s.sample) lines.push(`    ${e.occurred_at} ${e.kind} ${e.raw_ref ?? ''} — ${e.title}`)
  }
  lines.push('', r.mode === 'apply' ? `total: ${written} written (${fresh} were new of ${planned} planned)` : `total: ${fresh} would be written (${planned} planned)`)
  return `${lines.join('\n')}\n`
}
