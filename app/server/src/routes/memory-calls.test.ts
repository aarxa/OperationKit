/**
 * Call intake routes (obj 902184, EVENT-LOG-MEMORY.md §6 "Intake API"): who may write
 * a call and into which workspace, the `mci_` token lifecycle, uploads, the phone
 * path's consent rule and pre-transcription dedupe, the call list, and that a call
 * ingested through the door is found by segment search in its own workspace only.
 *
 * Every value is SYNTHETIC; nothing here is a real credential, person or call.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import { fileURLToPath } from 'url'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memory-calls-routes-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.JWT_SECRET = 'test-secret-memory-calls-routes-0123'
delete process.env.CC_MEMORY_CALL_INGEST_ENABLED
delete process.env.CC_MEMORY_TOOLS_ENABLED

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../__fixtures__/calls')

const { initDb, getDb } = await import('../db/index.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { default: memoryCallsRouter, resetCallIntakeRateLimits } = await import('./memory-calls.js')
const { default: memoryRouter } = await import('./memory.js')
const { closeMemoryStore } = await import('../services/memory-log/store.js')

const WS_A = 'calls-alpha'
const WS_B = 'calls-beta'
const ADMIN = 1
const MEMBER_A = 2
const MEMBER_B = 3

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
type Auth = { cookie?: string; bearer?: string; token?: string; session?: string }

let server: http.Server
let baseUrl: string
const realFetch = globalThis.fetch
const jwtFor = (id: number, role: 'admin' | 'member') => jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
const cookie = { admin: '', a: '', b: '' }
let agentKey = ''
let cardToken = ''

function setSetting(key: string, value: string | null): void {
  if (value === null) getDb().prepare('DELETE FROM settings WHERE key = ?').run(key)
  else getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

function headersFor(auth: Auth, json = true): Record<string, string> {
  const h: Record<string, string> = json ? { 'Content-Type': 'application/json' } : {}
  if (auth.cookie) h.Cookie = `token=${auth.cookie}`
  if (auth.bearer) h.Authorization = `Bearer ${auth.bearer}`
  if (auth.token) h['X-Intake-Token'] = auth.token
  if (auth.session) h['X-CC-Session-Token'] = auth.session
  return h
}

async function req(method: string, p: string, body: unknown, auth: Auth = {}): Promise<{ status: number; json: Loose }> {
  const res = await realFetch(`${baseUrl}${p}`, { method, headers: headersFor(auth), body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

const call = (uid: string, extra: Record<string, unknown> = {}) => ({
  uid, source: 'other', title: 'Quarterly lighthouse review', started_at: '2026-12-01T15:00:00Z',
  attendees: [{ name: 'Riley Ops', email: 'riley@ourco.example' }, { name: 'Kim Keeper', email: 'kim@lamp.example' }],
  recording_url: 'https://recordings.example/r/1',
  segments: [
    { seq: 0, speaker: 'Riley Ops', start_ms: 0, text: 'Welcome to the quarterly lighthouse review.' },
    { seq: 1, speaker: 'Kim Keeper', start_ms: 7_000, text: 'The foghorn upgrade shipped on time.' },
  ],
  ...extra,
})

beforeAll(async () => {
  initDb()
  const db = getDb()
  for (const ws of [WS_A, WS_B]) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(ws, ws)
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role, email) VALUES (?, ?, 'x', ?, ?)`)
  ins.run(ADMIN, 'admin', 'admin', 'riley@ourco.example')
  ins.run(MEMBER_A, 'ma', 'member', null)
  ins.run(MEMBER_B, 'mb', 'member', null)
  const mem = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`)
  mem.run(MEMBER_A, WS_A)
  mem.run(MEMBER_B, WS_B)
  db.prepare(`INSERT INTO objectives (id, title, workspace, status, created_by) VALUES (7001, 'card in A', ?, 'working', 1)`).run(WS_A)
  cookie.admin = jwtFor(ADMIN, 'admin')
  cookie.a = jwtFor(MEMBER_A, 'member')
  cookie.b = jwtFor(MEMBER_B, 'member')
  const k = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'a key', scopes: ['board:read', 'board:write'], workspaces: [WS_A] })
  if (!k.ok) throw new Error(k.error)
  agentKey = k.key.token
  cardToken = mintSessionToken({ objectiveId: 7001, workspace: WS_A, actingUserId: null })

  const app = express()
  app.use(express.json({ limit: '2mb' }))
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/memory', memoryCallsRouter)
  app.use('/api/memory', memoryRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await new Promise<void>(resolve => server.close(() => resolve()))
  closeMemoryStore()
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  setSetting('memory_call_ingest_enabled', '1')
  setSetting('memory_tools_enabled', '1')
  resetCallIntakeRateLimits()
  vi.unstubAllGlobals()
})

describe('mci_ intake tokens', () => {
  let token = ''
  let tokenId = 0

  it('only an admin in the browser can make one; it is shown once and stored hashed', async () => {
    expect((await req('POST', '/api/memory/call-intake/tokens', { workspace: WS_A, name: 'phone webhook' }, { cookie: cookie.a })).status).toBe(403)
    expect((await req('POST', '/api/memory/call-intake/tokens', { workspace: WS_A, name: 'phone webhook' }, { bearer: cookie.admin })).status).toBe(403)
    const r = await req('POST', '/api/memory/call-intake/tokens', { workspace: WS_A, name: 'phone webhook' }, { cookie: cookie.admin })
    expect(r.status).toBe(201)
    token = r.json.token
    tokenId = r.json.source.id
    expect(token).toMatch(/^mci_/)
    const stored = getDb().prepare('SELECT * FROM memory_call_intake_tokens WHERE id = ?').get(tokenId) as Record<string, unknown>
    expect(JSON.stringify(stored)).not.toContain(token)
    const list = await req('GET', '/api/memory/call-intake/tokens', undefined, { cookie: cookie.admin })
    expect(JSON.stringify(list.json)).not.toContain(token)
  })

  it('a token writes into ITS workspace only, and the call is searchable there by segment', async () => {
    const r = await req('POST', '/api/memory/calls', call('other:token-call-1'), { token })
    expect(r.status).toBe(201)
    expect(r.json).toMatchObject({ outcome: 'ingested', workspace: WS_A, call: { meeting_type: 'prospect', company: 'Lamp', segments: 2 } })
    expect((await req('POST', '/api/memory/calls', { ...call('other:token-call-2'), workspace: WS_B }, { token })).json.code).toBe('workspace_fixed_by_token')

    const hitA = await req('GET', `/api/memory/search?workspace=${WS_A}&q=foghorn`, undefined, { cookie: cookie.a })
    expect(hitA.status).toBe(200)
    expect(hitA.json.hits[0]).toMatchObject({ source: 'call_segment', speaker: 'Kim Keeper', offset: '00:00:07' })
    expect(hitA.json.hits[0].cite).toMatch(/^\[src: call \d+@00:00:07 · 2026-12-01 15:00Z\]$/)
    const hitB = await req('GET', `/api/memory/search?workspace=${WS_B}&q=foghorn`, undefined, { cookie: cookie.b })
    expect(hitB.status).toBe(200)
    expect(hitB.json.hits).toEqual([])
    // Member B cannot ask for A's log at all.
    expect((await req('GET', `/api/memory/search?workspace=${WS_A}&q=foghorn`, undefined, { cookie: cookie.b })).status).toBe(403)
  })

  it('re-posting the same uid is a 200 duplicate, not a second call', async () => {
    const r = await req('POST', '/api/memory/calls', call('other:token-call-1'), { token })
    expect(r.status).toBe(200)
    expect(r.json.outcome).toBe('duplicate')
    const list = await req('GET', `/api/memory/calls?workspace=${WS_A}`, undefined, { cookie: cookie.a })
    expect(list.json.calls.filter((c: Loose) => c.uid === 'other:token-call-1')).toHaveLength(1)
  })

  it('a revoked or unknown token is refused', async () => {
    expect((await req('POST', '/api/memory/calls', call('other:x'), { token: 'mci_not-a-real-token' })).status).toBe(401)
    expect((await req('DELETE', `/api/memory/call-intake/tokens/${tokenId}`, undefined, { cookie: cookie.admin })).status).toBe(200)
    expect((await req('POST', '/api/memory/calls', call('other:after-revoke'), { token })).status).toBe(401)
  })
})

describe('who may write a call', () => {
  it('a member in the browser, into a workspace they are in', async () => {
    expect((await req('POST', '/api/memory/calls', { ...call('other:member-a'), workspace: WS_A }, { cookie: cookie.a })).status).toBe(201)
    expect((await req('POST', '/api/memory/calls', { ...call('other:member-a-in-b'), workspace: WS_B }, { cookie: cookie.a })).json.code).toBe('workspace_forbidden')
    expect((await req('POST', '/api/memory/calls', call('other:no-ws'), { cookie: cookie.a })).json.code).toBe('workspace_required')
  })

  it('never an agent key, a bearer JWT or a card session', async () => {
    expect((await req('POST', '/api/memory/calls', { ...call('other:key'), workspace: WS_A }, { bearer: agentKey })).status).toBe(403)
    expect((await req('POST', '/api/memory/calls', { ...call('other:jwt'), workspace: WS_A }, { bearer: cookie.a })).status).toBe(403)
    const s = await req('POST', '/api/memory/calls', { ...call('other:card'), workspace: WS_A }, { session: cardToken })
    expect([401, 403]).toContain(s.status)
  })

  it('nothing is written while call ingest is off', async () => {
    setSetting('memory_call_ingest_enabled', null)
    const r = await req('POST', '/api/memory/calls', { ...call('other:off'), workspace: WS_A }, { cookie: cookie.a })
    expect(r).toMatchObject({ status: 403, json: { code: 'call_ingest_disabled' } })
  })

  it('a link to a card of another workspace is dropped, not stored', async () => {
    getDb().prepare(`INSERT INTO objectives (id, title, workspace, status, created_by) VALUES (7002, 'card in B', ?, 'working', 1)`).run(WS_B)
    const r = await req('POST', '/api/memory/calls', { ...call('other:links', { links: { card_ids: [7001, 7002] } }), workspace: WS_A }, { cookie: cookie.a })
    expect(r.status).toBe(201)
    expect(r.json.call.card_ids).toEqual([7001])
    expect(r.json.dropped_links).toBe(1)
  })
})

describe('upload and phone doors', () => {
  it('uploads a .vtt transcript as a call (multipart)', async () => {
    const form = new FormData()
    form.set('workspace', WS_A)
    form.set('title', 'Lighthouse sync (upload)')
    form.set('started_at', '2026-12-03T08:00:00Z')
    form.set('file', new Blob([fs.readFileSync(path.join(FIX, 'team-sync.vtt'))]), 'team-sync.vtt')
    const res = await realFetch(`${baseUrl}/api/memory/calls/upload`, { method: 'POST', headers: { Cookie: `token=${cookie.a}` }, body: form })
    const json = await res.json() as Loose
    expect(res.status).toBe(201)
    expect(json.results[0]).toMatchObject({ outcome: 'ingested', call: { segments: 3 } })
    const hit = await req('GET', `/api/memory/search?workspace=${WS_A}&q=beacon`, undefined, { cookie: cookie.a })
    expect(hit.json.hits[0]).toMatchObject({ speaker: 'Sam Build', offset: '00:00:06' })
  })

  it('a phone call needs a consent basis; the same provider id is a duplicate before Deepgram is paid again', async () => {
    const no = await req('POST', '/api/memory/calls/phone', { workspace: WS_A, audio_url: 'https://audio.example/c.mp3' }, { cookie: cookie.a })
    expect(no).toMatchObject({ status: 400, json: { code: 'consent_required' } })

    process.env.DEEPGRAM_API_KEY = 'dg_placeholder_for_tests'
    const deepgram = vi.fn(async () => new Response(fs.readFileSync(path.join(FIX, 'deepgram-response.json')), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', (async (url: string | URL, init?: RequestInit) => String(url).startsWith('https://api.deepgram.com/') ? deepgram() : realFetch(url, init)) as typeof fetch)
    const body = { workspace: WS_A, audio_url: 'https://audio.example/c.mp3', consent_basis: 'announced at call start', provider: 'testphone', provider_call_id: 'CA900', started_at: '2026-12-02T09:00:00Z', speakers: { 0: { name: 'Riley Ops' }, 1: { name: 'Pat Pilot' } } }
    const first = await req('POST', '/api/memory/calls/phone', body, { cookie: cookie.a })
    expect(first.status).toBe(201)
    expect(first.json).toMatchObject({ outcome: 'ingested', call: { uid: 'phone:testphone:CA900', segments: 3 } })
    const again = await req('POST', '/api/memory/calls/phone', body, { cookie: cookie.a })
    expect(again.json.outcome).toBe('duplicate')
    expect(deepgram).toHaveBeenCalledTimes(1)
    delete process.env.DEEPGRAM_API_KEY
  })
})

describe('call list', () => {
  it('lists the workspace\'s calls with source, type, company and recording link — never another workspace\'s', async () => {
    const a = await req('GET', `/api/memory/calls?workspace=${WS_A}`, undefined, { cookie: cookie.a })
    expect(a.status).toBe(200)
    const row = a.json.calls.find((c: Loose) => c.uid === 'other:token-call-1')
    expect(row).toMatchObject({ source: 'other', meeting_type: 'prospect', company: 'Lamp', recording_url: 'https://recordings.example/r/1', segment_count: 2 })
    expect(row.segments).toBeUndefined()
    const b = await req('GET', `/api/memory/calls?workspace=${WS_B}`, undefined, { cookie: cookie.b })
    expect(b.json.calls).toEqual([])
    expect((await req('GET', `/api/memory/calls?workspace=${WS_A}`, undefined, { cookie: cookie.b })).status).toBe(403)
  })
})
