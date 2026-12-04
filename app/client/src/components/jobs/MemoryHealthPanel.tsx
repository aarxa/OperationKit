/**
 * Jobs → Memory log health (obj 902191, docs/design/EVENT-LOG-MEMORY.md §16). Admin only
 * (JobsBoard renders it for global admins). Reads `GET /api/memory/status`.
 *
 * COUNTS ONLY, by construction: the route returns numbers, kinds, times and error codes,
 * never an event title or body, a call title, a company, a speaker or a transcript line.
 * The log holds client and prospect calls; this panel must never show their words.
 * READ-ONLY: nothing here starts, stops or changes ingest or search.
 */
import { useCallback, useEffect, useState } from 'react'
import { api, ApiError } from '../../lib/api'
import { Alert, Badge, Button, Card, Skeleton } from '../ui'
import { formatBytes, formatDateTime } from '../../lib/format'

export interface MemoryHealthWorkspace {
  workspace: string
  file: { exists: boolean; bytes: number }
  events: {
    total: number
    last_recorded_at: string | null
    write_lag_seconds: number | null
    redactions: number
    by_group: Record<string, number>
    per_day: Array<{ day: string; rows: number; bytes: number }>
  }
  calls: { total: number; segments: number; by_meeting_type: Record<string, number> }
  restricted: { visible: false } | { visible: true; calls: number; segments: number; events: number }
  ingest_errors: { total: number; in_window: number; redaction_failures: number; redaction_failures_in_window: number } | null
  queries: { total: number; ok: number; refused: number; errors: number; p95_ms: number | null }
}

export interface MemoryIngestSource {
  source: string
  state: 'not_started' | 'failing' | 'idle' | 'advancing'
  updated_at: string | null
  lag_seconds: number | null
  rows_read: number
  events_written: number
  errors: number
  consecutive_failures: number
  last_error_code: string | null
}

export interface MemoryHealthView {
  generated_at: string
  window_hours: number
  workspaces: MemoryHealthWorkspace[]
  install: null | {
    log_enabled: boolean
    tools_enabled: boolean
    ingest: {
      available: boolean
      sources: MemoryIngestSource[]
      backfill: { sources: number; not_started: number; failing: number; idle: number; advancing: number }
      unscoped_errors: { total: number; in_window: number } | null
    }
    person_files: { count: number; bytes: number }
    files_without_workspace: string[]
  }
}

const STATE_LABEL: Record<MemoryIngestSource['state'], string> = {
  advancing: 'Up to date',
  idle: 'Not moving',
  failing: 'Failing',
  not_started: 'Not started',
}

const STATE_TONE: Record<MemoryIngestSource['state'], 'verify' | 'amber' | 'alarm' | 'neutral'> = {
  advancing: 'verify',
  idle: 'amber',
  failing: 'alarm',
  not_started: 'neutral',
}

function lag(seconds: number | null): string {
  if (seconds === null) return '–'
  if (seconds < 90) return `${seconds}s`
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`
  if (seconds < 172_800) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86_400)}d`
}

function errText(err: unknown): string {
  if (err instanceof ApiError || err instanceof Error) return err.message || 'Could not load memory health.'
  return 'Could not load memory health.'
}

export function MemoryHealthPanel() {
  const [view, setView] = useState<MemoryHealthView | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const load = useCallback(() => {
    setLoading(true)
    setError('')
    api.get<MemoryHealthView>('/memory/status')
      .then(setView)
      .catch(err => setError(errText(err)))
      .finally(() => setLoading(false))
  }, [])
  useEffect(load, [load])

  const install = view?.install ?? null
  const rows = view?.workspaces ?? []

  return (
    <Card className="my-6 space-y-3" aria-labelledby="memory-health-title">
      <div className="flex flex-wrap items-start gap-2">
        <div className="flex-1 space-y-1">
          <h3 id="memory-health-title" className="font-display text-lg font-semibold tracking-tight text-fg-0">Memory log health</h3>
          <p className="text-sm text-fg-2">
            How much of the work history is in the event log, how fresh it is, and whether writes or searches are failing.
            Counts only: no card, chat or call text is shown here.
          </p>
        </div>
        <Button size="sm" variant="secondary" onClick={load} disabled={loading}>Refresh</Button>
      </div>

      {error && <Alert tone="alarm">{error}</Alert>}

      {!view && !error ? (
        <div className="space-y-2" aria-hidden="true">
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      ) : view ? (
        <>
          {install && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge tone={install.log_enabled ? 'verify' : 'neutral'}>{install.log_enabled ? 'Writing to the log: on' : 'Writing to the log: off'}</Badge>
              <Badge tone={install.tools_enabled ? 'verify' : 'neutral'}>{install.tools_enabled ? 'Memory search: on' : 'Memory search: off'}</Badge>
              {install.person_files.count > 0 && (
                <span className="text-fg-3">{install.person_files.count} private chat files ({formatBytes(install.person_files.bytes)})</span>
              )}
            </div>
          )}

          {rows.length === 0 ? (
            <p className="text-sm text-fg-3">No workspaces to show.</p>
          ) : (
            <div className="overflow-x-auto rounded-md border border-line">
              <table className="w-full text-sm" aria-label="Event log per workspace">
                <thead className="bg-surface-2 text-left text-xs text-fg-3">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-medium">Workspace</th>
                    <th scope="col" className="px-3 py-2 font-medium">Events</th>
                    <th scope="col" className="px-3 py-2 font-medium">Last write</th>
                    <th scope="col" className="px-3 py-2 font-medium">Calls</th>
                    <th scope="col" className="px-3 py-2 font-medium">Secrets removed</th>
                    <th scope="col" className="px-3 py-2 font-medium">Not stored</th>
                    <th scope="col" className="px-3 py-2 font-medium">Searches ({view.window_hours}h)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {rows.map(w => (
                    <tr key={w.workspace}>
                      <td className="px-3 py-2 font-medium text-fg-1">{w.workspace}</td>
                      <td className="px-3 py-2 text-fg-1">
                        {w.events.total.toLocaleString()}
                        {w.file.exists && <span className="ml-1 text-xs text-fg-3">({formatBytes(w.file.bytes)})</span>}
                      </td>
                      <td className="px-3 py-2 text-fg-2" title={w.events.last_recorded_at ?? undefined}>
                        {w.events.last_recorded_at ? `${formatDateTime(w.events.last_recorded_at).label} (${lag(w.events.write_lag_seconds)} ago)` : 'Nothing yet'}
                      </td>
                      <td className="px-3 py-2 text-fg-2">
                        {w.calls.total} ({w.calls.segments} lines)
                        {w.restricted.visible && w.restricted.calls > 0 && (
                          <span className="ml-1 text-xs text-fg-3">+ {w.restricted.calls} restricted</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-fg-2">{w.events.redactions}</td>
                      <td className="px-3 py-2">
                        {w.ingest_errors === null ? (
                          <span className="text-fg-3">–</span>
                        ) : w.ingest_errors.total === 0 ? (
                          <span className="text-fg-2">0</span>
                        ) : (
                          <Badge tone={w.ingest_errors.in_window > 0 ? 'alarm' : 'amber'}>
                            {w.ingest_errors.total} ({w.ingest_errors.redaction_failures} redaction)
                          </Badge>
                        )}
                      </td>
                      <td className="px-3 py-2 text-fg-2">
                        {w.queries.total}
                        {w.queries.errors > 0 && <Badge tone="alarm" className="ml-1">{w.queries.errors} failed</Badge>}
                        {w.queries.p95_ms !== null && <span className="ml-1 text-xs text-fg-3">p95 {w.queries.p95_ms} ms</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {install && (
            <section className="space-y-2" aria-labelledby="memory-ingest-title">
              <h4 id="memory-ingest-title" className="text-sm font-semibold text-fg-0">Ingest and backfill</h4>
              {!install.ingest.available ? (
                <p className="text-sm text-fg-3">This server's database has no ingest tables, so nothing is being copied into the log.</p>
              ) : install.ingest.sources.length === 0 ? (
                <p className="text-sm text-fg-3">No source has been read yet. Backfill starts when writing to the log is switched on.</p>
              ) : (
                <>
                  <p className="text-xs text-fg-3">
                    {install.ingest.backfill.advancing} up to date, {install.ingest.backfill.idle} not moving,
                    {' '}{install.ingest.backfill.failing} failing, {install.ingest.backfill.not_started} not started
                    {install.ingest.unscoped_errors && install.ingest.unscoped_errors.total > 0 && `; ${install.ingest.unscoped_errors.total} rows refused before they reached a workspace`}
                  </p>
                  <ul className="divide-y divide-line rounded-md border border-line" aria-label="Ingest sources">
                    {install.ingest.sources.map(s => (
                      <li key={s.source} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                        <span className="font-mono text-xs text-fg-1">{s.source}</span>
                        <Badge tone={STATE_TONE[s.state]}>{STATE_LABEL[s.state]}</Badge>
                        <span className="text-xs text-fg-3">last moved {lag(s.lag_seconds)} ago</span>
                        <span className="text-xs text-fg-3">{s.rows_read.toLocaleString()} read, {s.events_written.toLocaleString()} written</span>
                        {s.errors > 0 && <span className="text-xs text-danger">{s.errors} errors{s.last_error_code ? ` (last: ${s.last_error_code})` : ''}</span>}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {install.files_without_workspace.length > 0 && (
                <Alert tone="amber">Memory files with no workspace: {install.files_without_workspace.join(', ')}</Alert>
              )}
            </section>
          )}
        </>
      ) : null}
    </Card>
  )
}
