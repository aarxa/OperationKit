/**
 * Memory health view (obj 902191, EVENT-LOG-MEMORY.md §16): `GET /api/memory/status`
 * and `services/memory-log/health.ts`.
 *
 * Proves, against the shared fixture store (two workspaces, a client call, an
 * internal call and a restricted prospect call):
 *   - the documented metrics come back per workspace (events, groups, per-day rows
 *     and bytes, last write, redactions, calls by meeting type, digests, purges,
 *     ingest cursors / errors / redaction failures, query counts and p95);
 *   - a scoped caller sees only their own workspace's counts, and naming another
 *     workspace is a 403, never an empty 200;
 *   - restricted-call counts only for an admin in the browser;
 *   - install-wide ingest status (sources, backfill, unscoped errors) only for an
 *     admin; `available: false` only on a database without the ingest tables;
 *   - NO row text: no title, body, call title, company, speaker or segment word
 *     appears anywhere in the JSON (the default view never renders a transcript).
 *
 * Every value is a placeholder; nothing here is a real credential or transcript.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import Database from 'better-sqlite3'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memory-status-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.JWT_SECRET = 'test-secret-memory-status-0123456789'
delete process.env.CC_MEMORY_TOOLS_ENABLED
delete process.env.CC_MEMORY_LOG_ENABLED

const { initDb, getDb } = await import('../db/index.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { default: memoryRouter } = await import('./memory.js')
const { closeMemoryStore, appendEvents } = await import('../services/memory-log/store.js')
const { logMemoryQuery } = await import('../services/memory-log/access.js')
const { memoryHealthReport, installMemoryHealth, workspaceMemoryHealth, ingestSourceState, INGEST_IDLE_AFTER_SECONDS } = await import('../services/memory-log/health.js')
const { WS_A, WS_B, seedMemoryFixture } = await import('../__fixtures__/memory-log-fixture.js')

const ADMIN = 1
const MEMBER_A = 2
const MEMBER_B = 3
const NOBODY = 4

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

/** Words that exist only inside row text (titles, bodies, call titles, companies, speakers, segments). */
const ROW_TEXT = [
  'neon', 'zebra', 'zanzibar', 'Hello everyone', 'pricing', 'roadmap', 'merger', 'confidential',
  'Acme', 'acme.com', 'Dana', 'Sam', 'Lee', 'Board call', 'Internal sync', 'Acme weekly', 'PR 988',
  'placeholder-secret-value', 'REDACTED',
]

let server: http.Server
let baseUrl: string
let agentKey = ''
let sessionTok = ''

const jwtFor = (id: number, role: 'admin' | 'member') => jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

async function get(p: string, auth: { bearer?: string; cookie?: string; session?: string } = {}): Promise<{ status: number; json: Loose; text: string }> {
  const headers: Record<string, string> = {}
  if (auth.bearer) headers.Authorization = `Bearer ${auth.bearer}`
  if (auth.cookie) headers.Cookie = `token=${auth.cookie}`
  if (auth.session) headers['X-CC-Session-Token'] = auth.session
  const res = await fetch(`${baseUrl}${p}`, { headers })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json, text }
}

const wsOf = (body: Loose, ws: string) => (body.workspaces as Loose[]).find(w => w.workspace === ws)

beforeAll(async () => {
  initDb()
  const db = getDb()
  for (const ws of [WS_A, WS_B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(ADMIN, 'admin', 'admin')
  ins.run(MEMBER_A, 'a', 'member')
  ins.run(MEMBER_B, 'b', 'member')
  ins.run(NOBODY, 'nobody', 'member')
  const mem = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', ?)`)
  mem.run(MEMBER_A, WS_A, 'own')
  mem.run(MEMBER_B, WS_B, 'all')
  db.prepare(`INSERT INTO objectives (id, title, workspace, status, created_by) VALUES (101, 'card 101', ?, 'working', 1)`).run(WS_A)

  seedMemoryFixture()
  // One row the redactor rewrites (placeholder secret shape), so redaction counts are non-zero.
  appendEvents(WS_A, [{
    uid: 'status-test:redacted', occurred_at: '2026-12-02T12:00:00Z', kind: 'activity.error', actor_type: 'worker', card_id: 101,
    title: 'tool output', body: 'Authorization: Bearer placeholder-secret-value-abcdefghijklmnop0123456789',
  }])

  // Queries against each workspace (hash only, never the text).
  for (const ms of [5, 10, 15, 20, 400]) logMemoryQuery({ caller: 'person:1', workspace: WS_A, kind: 'search', text: 'neon', rows: 3, ms, outcome: 'ok' })
  logMemoryQuery({ caller: 'person:1', workspace: WS_A, kind: 'sql', text: 'ATTACH x', outcome: 'refused', code: 'forbidden_keyword' })
  logMemoryQuery({ caller: 'person:1', workspace: WS_A, kind: 'search', text: 'neon', outcome: 'error', code: 'internal_error' })
  logMemoryQuery({ caller: 'person:3', workspace: WS_B, kind: 'search', text: 'zanzibar', rows: 1, ms: 7, outcome: 'ok' })

  const key = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'reader', scopes: ['board:read'], workspaces: [WS_A] })
  if (!key.ok) throw new Error(key.error)
  agentKey = key.key.token
  sessionTok = mintSessionToken({ objectiveId: 101, workspace: WS_A, actingUserId: null })

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/memory', memoryRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  closeMemoryStore()
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('GET /api/memory/status — metrics from the fixture store', () => {
  it('reports counts and freshness per workspace for an admin in the browser', async () => {
    const r = await get('/api/memory/status', { cookie: jwtFor(ADMIN, 'admin') })
    expect(r.status).toBe(200)
    expect(r.json.workspaces.map((w: Loose) => w.workspace)).toEqual([WS_A, WS_B])
    const a = wsOf(r.json, WS_A)
    // 7 seeded events + 2 call headers + 1 call link + 1 redacted row.
    expect(a.events.total).toBe(11)
    expect(a.events.by_group).toMatchObject({ card: 1, session: 4, activity: 2, setting: 1, call: 3 })
    expect(a.events.last_occurred_at).toBe('2026-12-02T15:00:00.000Z')
    expect(typeof a.events.last_recorded_at).toBe('string')
    expect(a.events.write_lag_seconds).toBeGreaterThanOrEqual(0)
    expect(a.events.redactions).toBeGreaterThan(0)
    expect(a.events.redacted_rows).toBe(1)
    expect(a.events.per_day).toHaveLength(1)
    expect(a.events.per_day[0].rows).toBe(11)
    expect(a.events.per_day[0].bytes).toBeGreaterThan(0)
    expect(a.file.exists).toBe(true)
    expect(a.file.bytes).toBeGreaterThan(0)
    expect(a.calls).toEqual({ total: 2, segments: 3, linked_to_cards: 1, by_meeting_type: { client: 1, internal: 1 } })
    expect(a.digests).toBe(0)
    expect(a.purges).toBe(0)
    expect(a.file_cursors).toEqual([])
    // Restricted file: counts only, for the browser admin.
    expect(a.restricted).toMatchObject({ visible: true, calls: 1, segments: 1, events: 1 })
    // Query health from memory_query_log (no text).
    expect(a.queries).toMatchObject({ total: 7, ok: 5, refused: 1, errors: 1, by_kind: { search: 6, sql: 1 }, codes: { forbidden_keyword: 1, internal_error: 1 } })
    expect(a.queries.p95_ms).toBe(400)
    const b = wsOf(r.json, WS_B)
    expect(b.events.total).toBe(1)
    expect(b.queries.total).toBe(1)
    // Install-wide section for an admin. initDb creates the ingest tables (card 902181), so ingest is
    // available; nothing has run yet, so there are no sources and every error count is zero.
    expect(r.json.install).toMatchObject({ log_enabled: false, tools_enabled: false, files_without_workspace: [] })
    expect(r.json.install.ingest).toMatchObject({
      available: true,
      sources: [],
      backfill: { sources: 0, not_started: 0, failing: 0, idle: 0, advancing: 0 },
      unscoped_errors: { total: 0, in_window: 0, redaction_failures: 0, redaction_failures_in_window: 0, last_at: null, by_code: {} },
    })
    expect(a.ingest_errors).toMatchObject({ total: 0, redaction_failures: 0, by_code: {} })
  })

  it('never returns row text: no title, body, call title, company, speaker or segment word', async () => {
    const r = await get('/api/memory/status', { cookie: jwtFor(ADMIN, 'admin') })
    expect(r.status).toBe(200)
    for (const word of ROW_TEXT) expect(r.text, word).not.toContain(word)
  })

  it('a Bearer admin gets every workspace but not the restricted file', async () => {
    const r = await get('/api/memory/status', { bearer: jwtFor(ADMIN, 'admin') })
    expect(r.status).toBe(200)
    expect(wsOf(r.json, WS_A).restricted).toEqual({ visible: false })
    expect(r.json.install).not.toBeNull()
  })
})

describe('GET /api/memory/status — the workspace wall', () => {
  it("a member sees only their own workspace's counts, never the other's", async () => {
    const r = await get('/api/memory/status', { bearer: jwtFor(MEMBER_B, 'member') })
    expect(r.status).toBe(200)
    expect(r.json.workspaces.map((w: Loose) => w.workspace)).toEqual([WS_B])
    expect(r.json.install).toBeNull()
    expect(wsOf(r.json, WS_B).restricted).toEqual({ visible: false })
    // Nothing from alpha: not its counts, not its query log.
    expect(r.text).not.toContain(`"${WS_A}"`)
    expect(wsOf(r.json, WS_B).queries.total).toBe(1)
  })

  it('naming another workspace is a 403, not an empty 200', async () => {
    const r = await get(`/api/memory/status?workspace=${WS_A}`, { bearer: jwtFor(MEMBER_B, 'member') })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('workspace_forbidden')
    expect(r.text).not.toContain('events')
  })

  it('?workspace= narrows to one workspace the caller may see', async () => {
    const r = await get(`/api/memory/status?workspace=${WS_A}`, { bearer: jwtFor(MEMBER_A, 'member') })
    expect(r.status).toBe(200)
    expect(r.json.workspaces.map((w: Loose) => w.workspace)).toEqual([WS_A])
    expect(wsOf(r.json, WS_A).restricted).toEqual({ visible: false })
    const admin = await get(`/api/memory/status?workspace=${WS_B}`, { cookie: jwtFor(ADMIN, 'admin') })
    expect(admin.json.workspaces.map((w: Loose) => w.workspace)).toEqual([WS_B])
    const missing = await get('/api/memory/status?workspace=gamma', { cookie: jwtFor(ADMIN, 'admin') })
    expect(missing.status).toBe(404)
    const bad = await get('/api/memory/status?workspace=../x', { cookie: jwtFor(ADMIN, 'admin') })
    expect(bad.status).toBe(400)
  })

  it('a person in no workspace gets an empty list', async () => {
    const r = await get('/api/memory/status', { bearer: jwtFor(NOBODY, 'member') })
    expect(r.status).toBe(200)
    expect(r.json.workspaces).toEqual([])
  })

  it('agent keys, card sessions and anonymous callers are refused', async () => {
    expect((await get('/api/memory/status')).status).toBe(401)
    const key = await get('/api/memory/status', { bearer: agentKey })
    expect(key.status).toBe(403)
    const session = await get('/api/memory/status', { session: sessionTok })
    expect([401, 403]).toContain(session.status)
    expect(session.text).not.toContain('events')
  })

  it('rejects a non-numeric window', async () => {
    const r = await get('/api/memory/status?window_hours=abc', { cookie: jwtFor(ADMIN, 'admin') })
    expect(r.status).toBe(400)
  })
})

describe('health.ts — ingest bookkeeping (card 902181 tables)', () => {
  it('reports ingest as not available on a database without the ingest tables', () => {
    const bare = new Database(':memory:')
    try {
      bare.exec(`CREATE TABLE workspaces (slug TEXT PRIMARY KEY, name TEXT); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`)
      const now = new Date('2026-12-04T12:00:00.000Z')
      expect(installMemoryHealth(bare, now, 24).ingest).toEqual({
        available: false, sources: [], backfill: { sources: 0, not_started: 0, failing: 0, idle: 0, advancing: 0 }, unscoped_errors: null,
      })
      expect(workspaceMemoryHealth(bare, WS_A, { restricted: false, now, windowHours: 24, days: 7 }).ingest_errors).toBeNull()
    } finally {
      bare.close()
    }
  })

  it('reads cursors, backfill state and redaction failures when the ingest tables exist', () => {
    const db = getDb()
    // The tables come from initDb (db/schema/memory-ingest.ts, card 902181); this test only adds rows.
    const now = new Date('2026-12-04T12:00:00.000Z')
    const cur = db.prepare(`INSERT INTO memory_ingest_cursors (source, cursor, updated_at, rows_read, events_written, errors, consecutive_failures, last_error, last_error_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    cur.run('activity_log', '812', '2026-12-04T11:59:50.000Z', 900, 880, 2, 0, null, null)
    cur.run('objective_audit', '40', '2026-12-04T10:00:00.000Z', 40, 40, 0, 0, null, null)
    cur.run('session_starts', '', '2026-12-04T11:59:55.000Z', 0, 0, 3, 3, 'SQLITE_BUSY: database is locked by placeholder-secret-value', '2026-12-04T11:59:55.000Z')
    cur.run('transcript:cc-101-1', '1024', '2026-12-04T11:59:58.000Z', 12, 12, 0, 0, null, null)
    cur.run('transcript:cc-101-2', '2048', '2026-12-04T11:59:40.000Z', 8, 7, 1, 0, null, null)
    const err = db.prepare(`INSERT INTO memory_ingest_errors (source, file, uid, code, error, at) VALUES (?, ?, ?, ?, ?, ?)`)
    err.run('activity_log', `workspace:${WS_A}`, 'activity_log:1', 'redaction:residual', 'a detector still matched', '2026-12-04T11:00:00.000Z')
    err.run('activity_log', `workspace:${WS_A}`, 'activity_log:2', 'redaction:too_large', 'input too large', '2026-11-01T11:00:00.000Z')
    err.run('activity_log', `restricted:${WS_A}`, 'calls:1', 'redaction:residual', 'x', '2026-12-04T11:00:00.000Z')
    err.run('objective_audit', `workspace:${WS_B}`, 'objective_audit:9', 'workspace_wall', 'x', '2026-12-04T11:00:00.000Z')
    err.run('objective_audit', null, 'objective_audit:10', 'contract', 'x', '2026-12-04T11:30:00.000Z')

    const admin = memoryHealthReport(db, { workspaces: [WS_A, WS_B], restricted: true, install: true }, { now })
    const a = admin.workspaces.find(w => w.workspace === WS_A)!
    expect(a.ingest_errors).toMatchObject({ total: 3, in_window: 2, redaction_failures: 3, redaction_failures_in_window: 2 })
    expect(a.ingest_errors!.by_code).toEqual({ 'redaction:residual': 2, 'redaction:too_large': 1 })
    const b = admin.workspaces.find(w => w.workspace === WS_B)!
    expect(b.ingest_errors).toMatchObject({ total: 1, redaction_failures: 0, by_code: { workspace_wall: 1 } })

    const ingest = admin.install!.ingest
    expect(ingest.available).toBe(true)
    const by = Object.fromEntries(ingest.sources.map(s => [s.source, s]))
    expect(Object.keys(by).sort()).toEqual(['activity_log', 'objective_audit', 'session_starts', 'transcripts'])
    expect(by.activity_log).toMatchObject({ cursor: '812', state: 'advancing', lag_seconds: 10, rows_read: 900, events_written: 880 })
    expect(by.objective_audit.state).toBe('idle')
    expect(by.session_starts).toMatchObject({ state: 'failing', consecutive_failures: 3, last_error_code: 'SQLITE_BUSY' })
    expect(by.transcripts).toMatchObject({ rows_read: 20, events_written: 19, errors: 1, state: 'advancing' })
    expect(ingest.backfill).toEqual({ sources: 4, not_started: 0, failing: 1, idle: 1, advancing: 2 })
    expect(ingest.unscoped_errors).toMatchObject({ total: 1, by_code: { contract: 1 } })
    // The error MESSAGE never reaches the report (it is not guaranteed content-free).
    expect(JSON.stringify(admin)).not.toContain('placeholder-secret-value')
    expect(JSON.stringify(admin)).not.toContain('database is locked')

    // A caller without the restricted file does not see its errors either.
    const scoped = memoryHealthReport(db, { workspaces: [WS_A], restricted: false, install: false }, { now })
    expect(scoped.workspaces[0].ingest_errors).toMatchObject({ total: 2, redaction_failures: 2 })
    expect(scoped.install).toBeNull()
  })

  it('source state: not started, failing, idle, advancing', () => {
    const now = new Date('2026-12-04T12:00:00.000Z')
    const at = (s: number) => new Date(now.getTime() - s * 1000).toISOString()
    expect(ingestSourceState({ updated_at: null, rows_read: 0, consecutive_failures: 0 }, now)).toBe('not_started')
    expect(ingestSourceState({ updated_at: at(5), rows_read: 0, consecutive_failures: 0 }, now)).toBe('not_started')
    expect(ingestSourceState({ updated_at: at(5), rows_read: 10, consecutive_failures: 2 }, now)).toBe('failing')
    expect(ingestSourceState({ updated_at: at(INGEST_IDLE_AFTER_SECONDS + 1), rows_read: 10, consecutive_failures: 0 }, now)).toBe('idle')
    expect(ingestSourceState({ updated_at: at(30), rows_read: 10, consecutive_failures: 0 }, now)).toBe('advancing')
  })

  it('lists a memory file whose workspace row is gone (admin only)', () => {
    appendEvents('orphaned-ws', [{ uid: 'orphan:1', occurred_at: '2026-12-01T00:00:00Z', kind: 'card.status', actor_type: 'system', title: 't' }])
    const r = memoryHealthReport(getDb(), { workspaces: [], restricted: false, install: true })
    expect(r.install!.files_without_workspace).toEqual(['orphaned-ws'])
    expect(memoryHealthReport(getDb(), { workspaces: [], restricted: false, install: false }).install).toBeNull()
  })
})
