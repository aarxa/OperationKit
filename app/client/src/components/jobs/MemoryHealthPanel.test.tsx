// @vitest-environment jsdom
//
// Jobs → Memory log health (obj 902191): renders per-workspace counts and freshness,
// the ingest/backfill sources, the restricted-call count only when the API gives it,
// the "no source read yet" and "no ingest tables" notes, and an error. It renders only what the
// counts-only API returns, so no card, chat or call text can appear.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryHealthPanel, type MemoryHealthView } from './MemoryHealthPanel'

const { apiMock, store, ApiErrorMock } = vi.hoisted(() => {
  class ApiErrorMock extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  }
  const store: { res: unknown; fail: string | null } = { res: null, fail: null }
  const apiMock = {
    get: vi.fn(() => (store.fail ? Promise.reject(new ApiErrorMock(500, null, store.fail)) : Promise.resolve(structuredClone(store.res)))),
  }
  return { apiMock, store, ApiErrorMock }
})

vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: ApiErrorMock }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const VIEW: MemoryHealthView = {
  generated_at: '2026-12-04T12:00:00.000Z',
  window_hours: 24,
  workspaces: [
    {
      workspace: 'alpha',
      file: { exists: true, bytes: 204_800 },
      events: {
        total: 1234, last_recorded_at: '2026-12-04T11:59:30.000Z', write_lag_seconds: 30, redactions: 7,
        by_group: { card: 1000, session: 234 }, per_day: [{ day: '2026-12-04', rows: 1234, bytes: 100_000 }],
      },
      calls: { total: 3, segments: 42, by_meeting_type: { client: 2, internal: 1 } },
      restricted: { visible: true, calls: 2, segments: 9, events: 2 },
      ingest_errors: { total: 4, in_window: 1, redaction_failures: 3, redaction_failures_in_window: 1 },
      queries: { total: 50, ok: 47, refused: 1, errors: 2, p95_ms: 38 },
    },
    {
      workspace: 'beta',
      file: { exists: false, bytes: 0 },
      events: { total: 0, last_recorded_at: null, write_lag_seconds: null, redactions: 0, by_group: {}, per_day: [] },
      calls: { total: 0, segments: 0, by_meeting_type: {} },
      restricted: { visible: false },
      ingest_errors: { total: 0, in_window: 0, redaction_failures: 0, redaction_failures_in_window: 0 },
      queries: { total: 0, ok: 0, refused: 0, errors: 0, p95_ms: null },
    },
  ],
  install: {
    log_enabled: true,
    tools_enabled: false,
    ingest: {
      available: true,
      sources: [
        { source: 'activity_log', state: 'advancing', updated_at: '2026-12-04T11:59:50.000Z', lag_seconds: 10, rows_read: 900, events_written: 880, errors: 0, consecutive_failures: 0, last_error_code: null },
        { source: 'session_starts', state: 'failing', updated_at: '2026-12-04T11:00:00.000Z', lag_seconds: 3600, rows_read: 10, events_written: 9, errors: 3, consecutive_failures: 3, last_error_code: 'SQLITE_BUSY' },
      ],
      backfill: { sources: 2, not_started: 0, failing: 1, idle: 0, advancing: 1 },
      unscoped_errors: { total: 2, in_window: 0 },
    },
    person_files: { count: 3, bytes: 4096 },
    files_without_workspace: [],
  },
}

let root: Root
let host: HTMLDivElement

async function mount() {
  await act(async () => { root.render(<MemoryHealthPanel />) })
  await act(async () => { await Promise.resolve() })
}

beforeEach(() => {
  store.res = VIEW
  store.fail = null
  apiMock.get.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('MemoryHealthPanel', () => {
  it('shows counts and freshness per workspace from /memory/status', async () => {
    await mount()
    expect(apiMock.get).toHaveBeenCalledWith('/memory/status')
    const text = host.textContent ?? ''
    expect(text).toContain('Memory log health')
    expect(text).toContain('Counts only')
    const rows = [...host.querySelectorAll('table[aria-label="Event log per workspace"] tbody tr')]
    expect(rows.map(r => r.querySelector('td')?.textContent)).toEqual(['alpha', 'beta'])
    const alpha = rows[0].textContent ?? ''
    expect(alpha).toContain('1,234')
    expect(alpha).toContain('30s ago')
    expect(alpha).toContain('3 (42 lines)')
    expect(alpha).toContain('+ 2 restricted')
    expect(alpha).toContain('4 (3 redaction)')
    expect(alpha).toContain('2 failed')
    expect(alpha).toContain('p95 38 ms')
    expect(rows[1].textContent).toContain('Nothing yet')
    expect(rows[1].textContent).not.toContain('restricted')
  })

  it('shows the switches and every ingest source with its backfill state', async () => {
    await mount()
    const text = host.textContent ?? ''
    expect(text).toContain('Writing to the log: on')
    expect(text).toContain('Memory search: off')
    const sources = host.querySelector('ul[aria-label="Ingest sources"]')!
    expect(sources.textContent).toContain('activity_log')
    expect(sources.textContent).toContain('Up to date')
    expect(sources.textContent).toContain('Failing')
    expect(sources.textContent).toContain('3 errors (last: SQLITE_BUSY)')
    expect(text).toContain('1 up to date, 0 not moving, 1 failing, 0 not started; 2 rows refused before they reached a workspace')
  })

  it('says when no source has been read yet (ingest tables present, nothing run)', async () => {
    const zero = { total: 0, in_window: 0, redaction_failures: 0, redaction_failures_in_window: 0, last_at: null, by_code: {} }
    store.res = { ...VIEW, install: { ...VIEW.install!, ingest: { available: true, sources: [], backfill: { sources: 0, not_started: 0, failing: 0, idle: 0, advancing: 0 }, unscoped_errors: zero } } }
    await mount()
    expect(host.textContent).toContain('No source has been read yet')
    expect(host.textContent).not.toContain('no ingest tables')
    expect(host.querySelector('ul[aria-label="Ingest sources"]')).toBeNull()
  })

  it('says so when the database has no ingest tables, and hides install-wide parts for a non-admin view', async () => {
    store.res = { ...VIEW, install: { ...VIEW.install!, ingest: { available: false, sources: [], backfill: { sources: 0, not_started: 0, failing: 0, idle: 0, advancing: 0 }, unscoped_errors: null } } }
    await mount()
    expect(host.textContent).toContain("This server's database has no ingest tables")
    act(() => root.unmount())
    root = createRoot(host)
    store.res = { ...VIEW, install: null }
    await mount()
    expect(host.textContent).not.toContain('Ingest and backfill')
    expect(host.textContent).not.toContain('Writing to the log')
  })

  it('shows an error and offers Refresh', async () => {
    store.fail = 'memory health report failed'
    await mount()
    expect(host.textContent).toContain('memory health report failed')
    store.fail = null
    const refresh = [...host.querySelectorAll('button')].find(b => b.textContent === 'Refresh')!
    await act(async () => { refresh.click() })
    await act(async () => { await Promise.resolve() })
    expect(apiMock.get).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('alpha')
  })
})
