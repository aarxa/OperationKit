/**
 * Memory search routes (obj 902183, EVENT-LOG-MEMORY.md §8): /api/memory/* for
 * people and agent keys, the card worker's internal mirror, and the MCP tools
 * that wrap the public route over loopback. The core is tested in
 * services/memory-log/{search,sql}.test.ts; this file proves each door takes the
 * workspace from the CALLER, applies the "who may search" table, refuses
 * unsafe SQL, rate-limits, logs without text, and frames what reaches a model.
 *
 * Every value is a placeholder; nothing here is a real credential.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express, { Router } from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memory-routes-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.JWT_SECRET = 'test-secret-memory-routes-0123456789'
delete process.env.CC_MEMORY_TOOLS_ENABLED

const { initDb, getDb } = await import('../db/index.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { matchCardSessionRoute } = await import('../lib/card-session-scope.js')
const { default: memoryRouter, registerInternalMemoryLogRoutes } = await import('./memory.js')
const { default: agentMcpRouter, MCP_TOOLS } = await import('./agent-mcp.js')
const { resetMemoryRateLimits, MEMORY_RATE_LIMITS } = await import('../services/memory-log/access.js')
const { closeMemoryStore } = await import('../services/memory-log/store.js')
const { UNTRUSTED_OPEN, UNTRUSTED_CLOSE } = await import('../lib/untrusted-content.js')
const { CROSS_MARKER, WS_A, WS_B, seedMemoryFixture } = await import('../__fixtures__/memory-log-fixture.js')

const ADMIN = 1
const MEMBER_ALL = 2
const MEMBER_OWN = 3
const MEMBER_BETA = 4

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

let server: http.Server
let baseUrl: string
let fx: ReturnType<typeof seedMemoryFixture>
const keys: Record<string, string> = {}
let tok101 = ''
let tok201 = ''

const jwtFor = (id: number, role: 'admin' | 'member') => jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

function setSetting(key: string, value: string | null): void {
  if (value === null) getDb().prepare('DELETE FROM settings WHERE key = ?').run(key)
  else getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

async function get(p: string, auth: { bearer?: string; session?: string; cookie?: string } = {}): Promise<{ status: number; json: Loose; text: string }> {
  const headers: Record<string, string> = {}
  if (auth.bearer) headers.Authorization = `Bearer ${auth.bearer}`
  if (auth.cookie) headers.Cookie = `token=${auth.cookie}`
  if (auth.session) headers['X-CC-Session-Token'] = auth.session
  const res = await fetch(`${baseUrl}${p}`, { headers })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { /* framed text */ }
  return { status: res.status, json, text }
}

async function post(p: string, body: unknown, auth: { bearer?: string; session?: string } = {}): Promise<{ status: number; json: Loose; text: string }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (auth.bearer) headers.Authorization = `Bearer ${auth.bearer}`
  if (auth.session) headers['X-CC-Session-Token'] = auth.session
  const res = await fetch(`${baseUrl}${p}`, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { /* framed text */ }
  return { status: res.status, json, text }
}

let rpcId = 1
async function mcpCall(name: string, args: Record<string, unknown>, key: string): Promise<Loose> {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
  })
  expect(res.status).toBe(200)
  return (await res.json()).result
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  for (const ws of [WS_A, WS_B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(ADMIN, 'admin', 'admin')
  ins.run(MEMBER_ALL, 'all', 'member')
  ins.run(MEMBER_OWN, 'own', 'member')
  ins.run(MEMBER_BETA, 'beta', 'member')
  const mem = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', ?)`)
  mem.run(MEMBER_ALL, WS_A, 'all')
  mem.run(MEMBER_OWN, WS_A, 'own')
  mem.run(MEMBER_BETA, WS_B, 'all')
  const card = db.prepare(`INSERT INTO objectives (id, title, workspace, status, created_by) VALUES (?, ?, ?, 'working', ?)`)
  card.run(101, 'card 101', WS_A, ADMIN)
  card.run(102, 'card 102', WS_A, MEMBER_OWN)
  card.run(201, 'card 201', WS_B, ADMIN)
  card.run(103, 'ended card', WS_A, ADMIN)
  db.prepare(`UPDATE objectives SET status = 'done' WHERE id = 103`).run()

  fx = seedMemoryFixture()

  const mint = (label: string, scopes: string[], workspaces: string[] | null) => {
    const r = createAgentKey({ id: ADMIN, role: 'admin' }, { label, scopes, workspaces })
    if (!r.ok) throw new Error(r.error)
    return r.key.token
  }
  keys.alpha = mint('alpha reader', ['board:read'], [WS_A])
  keys.alphaBeta = mint('two workspaces', ['board:read'], [WS_A, WS_B])
  keys.everywhere = mint('no list', ['board:read'], null)
  keys.vaultOnly = mint('vault only', ['vault:read'], [WS_A])
  tok101 = mintSessionToken({ objectiveId: 101, workspace: WS_A, actingUserId: null })
  tok201 = mintSessionToken({ objectiveId: 201, workspace: WS_B, actingUserId: null })

  const internal = Router()
  registerInternalMemoryLogRoutes(internal)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/memory', memoryRouter)
  app.use('/api', agentMcpRouter)
  app.use('/api/internal', internal)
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

beforeEach(() => {
  resetMemoryRateLimits()
  setSetting('memory_tools_enabled', '1')
  setSetting('memory_worker_scope', null)
})

describe('switch', () => {
  it('everything is refused until settings.memory_tools_enabled = 1', async () => {
    setSetting('memory_tools_enabled', null)
    const pub = await get(`/api/memory/search?q=neon&workspace=${WS_A}`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(pub.status).toBe(403)
    expect(pub.json.code).toBe('memory_tools_disabled')
    const int = await get('/api/internal/objectives/101/memory-log/search?q=neon', { session: tok101 })
    expect(int.status).toBe(403)
    const mcp = await mcpCall('memory_search', { q: 'neon' }, keys.alpha)
    expect(mcp.isError).toBe(true)
  })
})

describe('/api/memory — the workspace comes from the caller', () => {
  it('a member with all-card visibility searches their workspace only', async () => {
    const r = await get(`/api/memory/search?q=neon&limit=50&workspace=${WS_A}`, { bearer: jwtFor(MEMBER_ALL, 'member') })
    expect(r.status).toBe(200)
    expect(r.json.workspace).toBe(WS_A)
    expect(r.json.hits.length).toBeGreaterThan(3)
    expect(r.text).not.toContain(CROSS_MARKER)
    expect(r.text).not.toContain('merger') // restricted: admins in the browser only
  })

  it("a member asking for a workspace they are not in gets 403, not that workspace's rows", async () => {
    const r = await get(`/api/memory/search?q=neon&workspace=${WS_B}`, { bearer: jwtFor(MEMBER_ALL, 'member') })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('workspace_forbidden')
    expect(r.text).not.toContain(CROSS_MARKER)
  })

  it('with one membership the workspace defaults to it; with none named and several possible it is required', async () => {
    const beta = await get('/api/memory/search?q=neon', { bearer: jwtFor(MEMBER_BETA, 'member') })
    expect(beta.status).toBe(200)
    expect(beta.json.hits.map((h: Loose) => h.card_id)).toEqual([201])
    const admin = await get('/api/memory/search?q=neon', { bearer: jwtFor(ADMIN, 'admin') })
    expect(admin.status).toBe(400)
    expect(admin.json.code).toBe('workspace_required')
    const bad = await get('/api/memory/search?q=neon&workspace=../beta', { bearer: jwtFor(ADMIN, 'admin') })
    expect(bad.status).toBe(400)
    const missing = await get('/api/memory/search?q=neon&workspace=nope', { bearer: jwtFor(ADMIN, 'admin') })
    expect(missing.status).toBe(404)
  })

  it('a member limited to their own cards sees those cards (plus calls) and may not run SQL', async () => {
    const r = await get(`/api/memory/search?q=neon&limit=50&workspace=${WS_A}`, { bearer: jwtFor(MEMBER_OWN, 'member') })
    expect(r.status).toBe(200)
    const events = r.json.hits.filter((h: Loose) => h.source === 'event')
    expect(events.map((h: Loose) => h.card_id)).toEqual([102])
    const read = await get(`/api/memory/events/${fx.a101Status}?workspace=${WS_A}`, { bearer: jwtFor(MEMBER_OWN, 'member') })
    expect(read.status).toBe(404)
    const sql = await post('/api/memory/sql', { workspace: WS_A, sql: 'SELECT 1' }, { bearer: jwtFor(MEMBER_OWN, 'member') })
    expect(sql.status).toBe(403)
    expect(sql.json.code).toBe('sql_not_allowed')
  })

  it('an admin in the browser also reads restricted calls; any workspace that exists', async () => {
    const r = await get(`/api/memory/search?q=merger&workspace=${WS_A}`, { cookie: jwtFor(ADMIN, 'admin') })
    expect(r.json.hits).toHaveLength(1)
    expect(r.json.hits[0].file).toBe('restricted')
    // the same admin with a Bearer JWT (not the browser cookie) does not get the restricted file
    const bearer = await get(`/api/memory/search?q=merger&workspace=${WS_A}`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(bearer.json.hits).toEqual([])
    const b = await get(`/api/memory/search?q=neon&workspace=${WS_B}`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(b.json.hits.map((h: Loose) => h.card_id)).toEqual([201])
  })

  it('read, call, timeline and schema routes answer for an allowed caller', async () => {
    const auth = { bearer: jwtFor(MEMBER_ALL, 'member') }
    const ev = await get(`/api/memory/events/${fx.a101End}?context=1&workspace=${WS_A}`, auth)
    expect(ev.status).toBe(200)
    expect(ev.json.event.kind).toBe('session.end')
    expect(ev.json.before).toHaveLength(1)
    const call = await get(`/api/memory/calls/${fx.callLinked}?workspace=${WS_A}`, auth)
    expect(call.json.call.segments).toHaveLength(2)
    const tl = await get(`/api/memory/cards/101/timeline?workspace=${WS_A}`, auth)
    expect(tl.json.events.every((e: Loose) => e.card_id === 101)).toBe(true)
    const schema = await get(`/api/memory/schema?workspace=${WS_A}`, auth)
    expect(schema.json.sql_allowed).toBe(true)
    expect(schema.json.tables.events).toContain('kind')
  })
})

describe('/api/memory — agent keys', () => {
  it("a key's workspace list is the wall: another workspace is 403 from the guard", async () => {
    const r = await get(`/api/memory/search?q=neon&workspace=${WS_B}`, { bearer: keys.alpha })
    expect(r.status).toBe(403)
    expect(r.text).not.toContain(CROSS_MARKER)
    const sql = await post('/api/memory/sql', { workspace: WS_B, sql: 'SELECT * FROM events' }, { bearer: keys.alpha })
    expect(sql.status).toBe(403)
  })

  it('a single-workspace key defaults to it; a key never reads restricted calls', async () => {
    const r = await get('/api/memory/search?q=neon&limit=50', { bearer: keys.alpha })
    expect(r.status).toBe(200)
    expect(r.json.workspace).toBe(WS_A)
    expect(r.text).not.toContain('merger')
  })

  it('a key with no workspace list is refused', async () => {
    const r = await get(`/api/memory/search?q=neon&workspace=${WS_A}`, { bearer: keys.everywhere })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('key_needs_workspace_list')
  })

  it('a key without board:read is refused by the guard', async () => {
    const r = await get(`/api/memory/search?q=neon&workspace=${WS_A}`, { bearer: keys.vaultOnly })
    expect(r.status).toBe(403)
    expect(r.json.missing_scope).toBe('board:read')
  })
})

describe('/api/memory/sql — read-only, one workspace', () => {
  const admin = () => ({ bearer: jwtFor(ADMIN, 'admin') })

  it('runs a SELECT on the caller workspace file only', async () => {
    const r = await post('/api/memory/sql', { workspace: WS_A, sql: 'SELECT DISTINCT card_id FROM events WHERE card_id IS NOT NULL ORDER BY card_id' }, admin())
    expect(r.status).toBe(200)
    expect(r.json.rows).toEqual([[101], [102]])
    const b = await post('/api/memory/sql', { workspace: WS_B, sql: 'SELECT DISTINCT card_id FROM events' }, admin())
    expect(b.json.rows).toEqual([[201]])
  })

  it('refuses writes, ATTACH, PRAGMA and denied functions with a 400 and a code', async () => {
    const other = path.join(process.env.CC_MEMORY_DIR!, `${WS_B}.db`)
    for (const [sql, code] of [
      [`ATTACH '${other}' AS b`, 'not_select'],
      [`WITH x AS (SELECT 1) ATTACH '${other}' AS b`, 'forbidden_keyword'],
      ['DELETE FROM events', 'not_select'],
      ['PRAGMA query_only = OFF', 'not_select'],
      ["SELECT load_extension('x')", 'forbidden_function'],
      ['SELECT * FROM purge_grants', 'forbidden_table'],
    ]) {
      const r = await post('/api/memory/sql', { workspace: WS_A, sql }, admin())
      expect(r.status, sql).toBe(400)
      expect(r.json.code, sql).toBe(code)
    }
  })

  it('a row limit in the body lowers the cap', async () => {
    const r = await post('/api/memory/sql', { workspace: WS_A, sql: 'SELECT id FROM events', limit: 2 }, admin())
    expect(r.json.rows).toHaveLength(2)
    expect(r.json.truncated_by).toBe('rows')
  })

  it(`rate limit: ${MEMORY_RATE_LIMITS.sql} queries a minute per caller, then 429`, async () => {
    for (let i = 0; i < MEMORY_RATE_LIMITS.sql; i++) {
      const r = await post('/api/memory/sql', { workspace: WS_A, sql: 'SELECT 1' }, admin())
      expect(r.status).toBe(200)
    }
    const over = await post('/api/memory/sql', { workspace: WS_A, sql: 'SELECT 1' }, admin())
    expect(over.status).toBe(429)
    expect(over.json.code).toBe('rate_limited')
    // another caller is unaffected
    const other = await post('/api/memory/sql', { workspace: WS_A, sql: 'SELECT 1' }, { bearer: jwtFor(MEMBER_ALL, 'member') })
    expect(other.status).toBe(200)
  }, 30_000)

  it('every query is logged with a hash, never its text', async () => {
    await post('/api/memory/sql', { workspace: WS_A, sql: "SELECT 'needle-in-the-log'" }, admin())
    await get(`/api/memory/search?q=needle-words&workspace=${WS_A}`, admin())
    const rows = getDb().prepare('SELECT * FROM memory_query_log ORDER BY id DESC LIMIT 2').all() as Array<Record<string, unknown>>
    expect(rows.map(r => r.kind).sort()).toEqual(['search', 'sql'])
    for (const r of rows) {
      expect(r.caller).toBe(`person:${ADMIN}`)
      expect(r.workspace).toBe(WS_A)
      expect(String(r.text_sha256)).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(JSON.stringify(getDb().prepare('SELECT * FROM memory_query_log').all())).not.toMatch(/needle/)
  })
})

describe('/api/internal/objectives/:id/memory-log — card workers', () => {
  it('is on the card-session allow-list (own card only)', () => {
    expect(matchCardSessionRoute('GET', '/objectives/101/memory-log/search')).toEqual({ scope: 'own', id: 101 })
    expect(matchCardSessionRoute('GET', '/objectives/101/memory-log/events/r12')).toEqual({ scope: 'own', id: 101 })
    expect(matchCardSessionRoute('POST', '/objectives/101/memory-log/sql')).toEqual({ scope: 'own', id: 101 })
    expect(matchCardSessionRoute('DELETE', '/objectives/101/memory-log/sql')).toBeNull()
    expect(matchCardSessionRoute('GET', '/objectives/101/memory-log/anything')).toBeNull()
  })

  it('needs the card own token: none = 401, another card = 403, an ended card = 401', async () => {
    expect((await get('/api/internal/objectives/101/memory-log/search?q=neon')).status).toBe(401)
    const other = await get('/api/internal/objectives/102/memory-log/search?q=neon', { session: tok101 })
    expect(other.status).toBe(403)
    expect(other.json.code).toBe('not_own_card')
    const ended = mintSessionToken({ objectiveId: 103, workspace: WS_A, actingUserId: null })
    expect((await get('/api/internal/objectives/103/memory-log/search?q=neon', { session: ended })).status).toBe(401)
  })

  it('never takes a workspace parameter', async () => {
    const r = await get(`/api/internal/objectives/101/memory-log/search?q=neon&workspace=${WS_B}`, { session: tok101 })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('workspace_not_allowed')
    const s = await post('/api/internal/objectives/101/memory-log/sql', { sql: 'SELECT 1', workspace: WS_B }, { session: tok101 })
    expect(s.status).toBe(400)
  })

  it("by default a worker sees its own card's events only, framed as untrusted content", async () => {
    const r = await get('/api/internal/objectives/101/memory-log/search?q=neon&limit=50', { session: tok101 })
    expect(r.status).toBe(200)
    expect(r.text.startsWith(`${UNTRUSTED_OPEN} source="memory-log" scope="${WS_A}" from="memory_search">>>`)).toBe(true)
    expect(r.text.trimEnd().endsWith(UNTRUSTED_CLOSE)).toBe(true)
    const j = await get('/api/internal/objectives/101/memory-log/search?q=neon&limit=50&format=json', { session: tok101 })
    for (const h of j.json.hits) {
      if (h.source === 'event') expect(h.card_id).toBe(101)
      else expect(h.call_id).toBe(fx.callLinked)
    }
    expect(j.text).not.toContain('zebra')
    expect(j.text).not.toContain(CROSS_MARKER)
    const blocked = await get(`/api/internal/objectives/101/memory-log/events/${fx.a102Blocker}?format=json`, { session: tok101 })
    expect(blocked.status).toBe(404)
    const sql = await post('/api/internal/objectives/101/memory-log/sql?format=json', { sql: 'SELECT 1' }, { session: tok101 })
    expect(sql.status).toBe(403)
    expect(sql.json.code).toBe('sql_not_allowed')
  })

  it('memory_worker_scope=workspace widens a worker to its whole workspace (still never another one)', async () => {
    setSetting('memory_worker_scope', 'workspace')
    const r = await get('/api/internal/objectives/101/memory-log/search?q=zebra&format=json', { session: tok101 })
    expect(r.json.hits.map((h: Loose) => h.card_id)).toEqual([102])
    const sql = await post('/api/internal/objectives/101/memory-log/sql?format=json', { sql: 'SELECT DISTINCT card_id FROM events WHERE card_id IS NOT NULL ORDER BY 1' }, { session: tok101 })
    expect(sql.status).toBe(200)
    expect(sql.json.rows).toEqual([[101], [102]])
    // a token for a card in the other workspace reads that workspace's file, never alpha's
    const beta = await post('/api/internal/objectives/201/memory-log/sql?format=json', { sql: 'SELECT DISTINCT card_id FROM events' }, { session: tok201 })
    expect(beta.json.rows).toEqual([[201]])
  })
})

describe('MCP tools (thin wrappers over /api/memory)', () => {
  it('are read-only board:read tools', () => {
    for (const name of ['memory_search', 'memory_read', 'memory_sql']) {
      const t = MCP_TOOLS.find(x => x.name === name)!
      expect(t, name).toBeTruthy()
      expect(t.access).toBe('read')
      expect(t.scope).toBe('board:read')
    }
  })

  it('memory_search returns hits of the key workspace inside an untrusted frame', async () => {
    const res = await mcpCall('memory_search', { q: 'neon', limit: 50 }, keys.alpha)
    expect(res.isError).toBeFalsy()
    const out = res.structuredContent
    expect(out.workspace).toBe(WS_A)
    expect(out.untrusted).toBe(true)
    expect(out.result.startsWith(`${UNTRUSTED_OPEN} source="memory-log" scope="${WS_A}"`)).toBe(true)
    expect(out.result).toContain('[src: card #101')
    expect(out.result).not.toContain(CROSS_MARKER)
  })

  it('a two-workspace key must name one, and only gets that one', async () => {
    const none = await mcpCall('memory_search', { q: 'neon' }, keys.alphaBeta)
    expect(none.isError).toBe(true)
    const b = await mcpCall('memory_search', { q: 'neon', workspace: WS_B }, keys.alphaBeta)
    expect(b.structuredContent.result).toContain(CROSS_MARKER)
    expect(b.structuredContent.result).not.toContain('pricing')
  })

  it('memory_read reads one event, a call or a card timeline', async () => {
    const ev = await mcpCall('memory_read', { event_id: fx.a101End, context: 1 }, keys.alpha)
    expect(ev.structuredContent.result).toContain('PR 988')
    const pasted = await mcpCall('memory_read', { event_id: `ev ${fx.a101End}` }, keys.alpha)
    expect(pasted.structuredContent.result).toContain('PR 988')
    const pastedCall = await mcpCall('memory_read', { call_id: `call ${fx.callLinked}@00:14:32` }, keys.alpha)
    expect(pastedCall.structuredContent.result).toContain('pricing')
    const call = await mcpCall('memory_read', { call_id: fx.callLinked }, keys.alpha)
    expect(call.structuredContent.result).toContain('pricing')
    const tl = await mcpCall('memory_read', { card_id: 101 }, keys.alpha)
    expect(tl.structuredContent.result).toContain('"card_id": 101')
    const both = await mcpCall('memory_read', { event_id: 1, card_id: 101 }, keys.alpha)
    expect(both.isError).toBe(true)
  })

  it('memory_sql without sql returns the schema; with sql runs it; unsafe sql is an error', async () => {
    const schema = await mcpCall('memory_sql', {}, keys.alpha)
    expect(schema.structuredContent.result).toContain('call_segments')
    const ok = await mcpCall('memory_sql', { sql: 'SELECT COUNT(*) AS n FROM events WHERE card_id = ?', params: [101] }, keys.alpha)
    expect(ok.isError).toBeFalsy()
    expect(ok.structuredContent.result).toContain('"n"')
    const bad = await mcpCall('memory_sql', { sql: `ATTACH '${path.join(process.env.CC_MEMORY_DIR!, `${WS_B}.db`)}' AS b` }, keys.alpha)
    expect(bad.isError).toBe(true)
    expect(bad.structuredContent.code).toBe('not_select')
    const cross = await mcpCall('memory_sql', { sql: 'SELECT * FROM events', workspace: WS_B }, keys.alpha)
    expect(cross.isError).toBe(true)
  })
})

describe('GET rules — effective standing rules, workspace-scoped (obj 902190)', () => {
  const OWNER_SENDER = { kind: 'sender' as const, sender: { kind: 'owner' as const, verified: true, label: 'Admin', username: 'admin' } }
  const BOT_AUTHOR = { kind: 'bot' as const, slug: 'operation-kit-dev' }
  const at = (s: number) => new Date(Date.UTC(2026, 11, 3, 12, 0, s)).toISOString()
  let ownerNeon = 0
  let botNeon = 0

  beforeAll(async () => {
    const { recordRule } = await import('../services/memory-log/rules.js')
    const { withMemoryReader } = await import('../services/memory-log/store.js')
    const db = getDb()
    const add = (ws: string, uid: string, text: string, by: Parameters<typeof recordRule>[3], extra: Record<string, unknown> = {}, s = 0) =>
      recordRule(db, ws, { uid, occurred_at: at(s), text, raw_ref: `test:${uid}`, ...extra }, by)
    add(WS_A, 'rt:owner-neon', 'Neon stays off until the owner turns it on', OWNER_SENDER, { subject: 'neon' }, 1)
    add(WS_A, 'rt:bot-neon', 'Neon switches itself back on', BOT_AUTHOR, { subject: 'neon' }, 2)
    add(WS_A, 'rt:card102', 'Card 102 deploys only on my word', OWNER_SENDER, { subject: 'deploys', scope: 'card:102' }, 3)
    add(WS_B, 'rt:beta', `${CROSS_MARKER} beta-only rule`, OWNER_SENDER, { subject: 'neon' }, 4)
    const id = (uid: string) => withMemoryReader(WS_A, d => (d.prepare('SELECT id FROM events WHERE uid = ?').get(uid) as { id: number }).id, 0)
    ownerNeon = id('rt:owner-neon')
    botNeon = id('rt:bot-neon')
  })

  it('returns the owner rule as effective and keeps the bot rule as overruled history', async () => {
    const r = await get(`/api/memory/rules?workspace=${WS_A}`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(r.status).toBe(200)
    expect(r.json.workspace).toBe(WS_A)
    expect(r.json.effective.map((v: Loose) => v.event_id)).toEqual([ownerNeon])
    expect(r.json.effective[0]).toMatchObject({ author: 'owner', rank: 1, status: 'effective' })
    expect(r.json.history).toEqual([expect.objectContaining({ event_id: botNeon, author: 'bot', status: 'overruled', by_event_id: ownerNeon })])
    expect(r.text).not.toContain(CROSS_MARKER)
    expect(r.text).not.toContain('Card 102 deploys') // a card rule needs that card's context
    const noHistory = await get(`/api/memory/rules?workspace=${WS_A}&history=0`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(noHistory.json.history).toEqual([])
  })

  it('another workspace answers only its own rules; a non-member is refused', async () => {
    const beta = await get(`/api/memory/rules?workspace=${WS_B}`, { bearer: jwtFor(MEMBER_BETA, 'member') })
    expect(beta.status).toBe(200)
    expect(beta.json.effective.map((v: Loose) => v.text)).toEqual([`${CROSS_MARKER} beta-only rule`])
    expect(beta.text).not.toContain('Neon stays off')
    const refused = await get(`/api/memory/rules?workspace=${WS_A}`, { bearer: jwtFor(MEMBER_BETA, 'member') })
    expect(refused.status).toBe(403)
    expect(refused.text).not.toContain('Neon stays off')
  })

  it('card rules only for a card the caller may see', async () => {
    const own = await get(`/api/memory/rules?workspace=${WS_A}&card=102`, { bearer: jwtFor(MEMBER_OWN, 'member') })
    expect(own.status).toBe(200)
    expect(own.json.effective.map((v: Loose) => v.text)).toContain('Card 102 deploys only on my word')
    const hidden = await get(`/api/memory/rules?workspace=${WS_A}&card=101`, { bearer: jwtFor(MEMBER_OWN, 'member') })
    expect(hidden.status).toBe(404)
    expect((await get(`/api/memory/rules?workspace=${WS_A}&card=abc`, { bearer: jwtFor(ADMIN, 'admin') })).status).toBe(400)
  })

  it('a card worker reads its own workspace rules through the internal mirror, never another card\'s', async () => {
    expect(matchCardSessionRoute('GET', '/objectives/101/memory-log/rules')).toEqual({ scope: 'own', id: 101 })
    const r = await get('/api/internal/objectives/101/memory-log/rules?format=json', { session: tok101 })
    expect(r.status).toBe(200)
    expect(r.json.context).toEqual({ card: 101, bot: null })
    expect(r.json.effective.map((v: Loose) => v.event_id)).toEqual([ownerNeon])
    expect(r.text).not.toContain('Card 102 deploys')
    expect((await get('/api/internal/objectives/101/memory-log/rules?card=102', { session: tok101 })).status).toBe(404)
    const framed = await get('/api/internal/objectives/101/memory-log/rules', { session: tok101 })
    expect(framed.text).toContain('UNTRUSTED-CONTENT')
    const beta = await get('/api/internal/objectives/201/memory-log/rules?format=json', { session: tok201 })
    expect(beta.json.effective.map((v: Loose) => v.text)).toEqual([`${CROSS_MARKER} beta-only rule`])
  })

  it('search hits for rules carry their resolved status', async () => {
    const r = await get(`/api/memory/search?q=neon&kinds=rule.set&workspace=${WS_A}`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(r.status).toBe(200)
    const byId = Object.fromEntries(r.json.hits.map((h: Loose) => [h.id, h.rule]))
    expect(byId[ownerNeon]).toMatchObject({ status: 'effective', author: 'owner', rank: 1 })
    expect(byId[botNeon]).toMatchObject({ status: 'overruled', author: 'bot', by_event_id: ownerNeon })
  })
})

describe('index routes — entities and digests, derived from the log (obj 902186)', () => {
  beforeAll(async () => {
    const { rebuildIndex } = await import('../services/memory-log/index-layer.js')
    expect(rebuildIndex(WS_A).mode).toBe('rebuild')
    expect(rebuildIndex(WS_B).mode).toBe('rebuild')
    expect(rebuildIndex({ kind: 'restricted', workspace: WS_A }).mode).toBe('rebuild')
  })

  it("an entity lookup answers with the caller's workspace's source events and their cites", async () => {
    const r = await get(`/api/memory/entities/card/101?workspace=${WS_A}&limit=50`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(r.status).toBe(200)
    expect(r.json.entity).toMatchObject({ kind: 'card', key: '101' })
    const ids = r.json.pointers.map((p: Loose) => p.event_id)
    expect(ids).toEqual(expect.arrayContaining([fx.a101Status, fx.a101End]))
    expect(r.json.pointers.every((p: Loose) => p.card_id === 101 && /^\[src: card #101 · ev \d+ · /.test(p.cite))).toBe(true)
    expect(r.text).not.toContain(CROSS_MARKER)
    const beta = await get('/api/memory/entities/card/201', { bearer: jwtFor(MEMBER_BETA, 'member') })
    expect(beta.json.pointers.map((p: Loose) => p.event_id)).toEqual([fx.b201])
    // Card 101 lives in alpha: beta's index has no such entity.
    expect((await get('/api/memory/entities/card/101', { bearer: jwtFor(MEMBER_BETA, 'member') })).status).toBe(404)
  })

  it('speaker turns come back as call segments with a time-offset cite', async () => {
    const r = await get(`/api/memory/entities/person/Dana?workspace=${WS_A}`, { bearer: jwtFor(MEMBER_ALL, 'member') })
    expect(r.status).toBe(200)
    expect(r.json.pointers.map((p: Loose) => p.ref)).toEqual([`call ${fx.callLinked}@00:14:32`, `call ${fx.callLinked}@00:00:05`])
    expect(r.json.pointers[0].source).toBe('call_segment')
  })

  it('a member limited to their own cards sees only those pointers and digests, and may not list the whole index', async () => {
    const auth = { bearer: jwtFor(MEMBER_OWN, 'member') }
    expect((await get(`/api/memory/entities/card/101?workspace=${WS_A}`, auth)).status).toBe(404)
    const own = (await get(`/api/memory/entities/card/102?workspace=${WS_A}`, auth)).json.pointers
    expect(own.map((p: Loose) => p.event_id)).toContain(fx.a102Blocker)
    expect(own.every((p: Loose) => p.card_id === 102)).toBe(true)
    const list = await get(`/api/memory/entities?workspace=${WS_A}`, auth)
    expect(list.status).toBe(403)
    expect(list.json.code).toBe('index_list_not_allowed')
    expect((await get(`/api/memory/digests/card/101?workspace=${WS_A}`, auth)).status).toBe(404)
    expect((await get(`/api/memory/digests/day/2026-12-01?workspace=${WS_A}`, auth)).status).toBe(403)
    const admin = await get(`/api/memory/entities?workspace=${WS_A}&kind=company`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(admin.json.entities.map((e: Loose) => e.key)).toEqual(['acme.com'])
  })

  it('a digest is short, fully cited and points at the rows it rests on', async () => {
    const r = await get(`/api/memory/digests/card/101?workspace=${WS_A}`, { bearer: jwtFor(MEMBER_ALL, 'member') })
    expect(r.status).toBe(200)
    expect(r.json.digest.summary.length).toBeLessThanOrEqual(600)
    expect(r.json.digest.summary).toMatch(/\]$/)
    expect(r.json.digest.cites).toContain(`ev ${fx.a101End}`)
    const sess = await get(`/api/memory/digests/session/cc-101-1?workspace=${WS_A}`, { bearer: jwtFor(MEMBER_ALL, 'member') })
    expect(sess.json.digest.summary).toContain('Summary: Summary: neon setting checked, PR 988 opened.')
    // The restricted call's digest is in the restricted file: an admin in the browser only.
    expect((await get(`/api/memory/digests/call/r${fx.callRestricted}?workspace=${WS_A}`, { bearer: jwtFor(ADMIN, 'admin') })).status).toBe(404)
    const restricted = await get(`/api/memory/digests/call/r${fx.callRestricted}?workspace=${WS_A}`, { cookie: jwtFor(ADMIN, 'admin') })
    expect(restricted.status).toBe(200)
    expect(restricted.json.digest.summary).toContain(`[src: call r${fx.callRestricted}`)
    expect(restricted.json.digest.cites[0]).toMatch(/^ev r\d+$/)
  })

  it("the worker mirror reads its own card's index, framed; other cards are 404", async () => {
    expect(matchCardSessionRoute('GET', '/objectives/101/memory-log/entities/person/dana%40acme.com')).toEqual({ scope: 'own', id: 101 })
    expect(matchCardSessionRoute('GET', '/objectives/101/memory-log/digests/card/101')).toEqual({ scope: 'own', id: 101 })
    expect(matchCardSessionRoute('GET', '/objectives/101/memory-log/digests/day/2026-12-01')).toBeNull()
    const own = await get('/api/internal/objectives/101/memory-log/digests/card/101?format=json', { session: tok101 })
    expect(own.status).toBe(200)
    expect(own.json.digest.scope_key).toBe('101')
    expect((await get('/api/internal/objectives/101/memory-log/digests/card/102?format=json', { session: tok101 })).status).toBe(404)
    const framed = await get('/api/internal/objectives/101/memory-log/entities/card/101', { session: tok101 })
    expect(framed.text.startsWith(UNTRUSTED_OPEN.split('\n')[0].slice(0, 20))).toBe(true)
  })

  it('memory_sql may read the derived index and join it back to events', async () => {
    const r = await post('/api/memory/sql', {
      workspace: WS_A,
      sql: `SELECT r.entity_key, e.kind FROM entity_refs r JOIN events e ON e.id = r.event_id WHERE r.entity_kind = 'company'`,
    }, { bearer: jwtFor(MEMBER_ALL, 'member') })
    expect(r.status).toBe(200)
    expect(r.json.rows).toEqual([['acme.com', 'call.recorded']])
    const ent = await post('/api/memory/sql', { workspace: WS_A, sql: `SELECT entity_kind, COUNT(*) AS n FROM entities GROUP BY entity_kind ORDER BY entity_kind` }, { bearer: jwtFor(MEMBER_ALL, 'member') })
    expect(ent.status).toBe(200)
    expect(ent.json.rows.map((x: Loose) => x[0])).toEqual(expect.arrayContaining(['card', 'company', 'person']))
  })
})
