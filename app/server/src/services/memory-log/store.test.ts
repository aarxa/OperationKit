/**
 * The event-log store (obj 902180, EVENT-LOG-MEMORY.md §4): inserts, uniqueness,
 * append-only enforcement (UPDATE, DELETE, REPLACE, UPSERT all refused),
 * workspace isolation (rows AND FTS), FTS indexing, body caps, redaction on
 * write, file routing (workspace / restricted / person) and calls.
 *
 * Every value below is a placeholder; nothing here is a real credential.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  appendCall,
  appendEvents,
  capBody,
  closeMemoryStore,
  ensureMemoryFile,
  memoryFilePath,
  openMemoryReader,
  withMemoryReader,
} from './store.js'
import { applyMemoryPragmas } from './schema.js'
import { clearRegisteredSecretsForTests, registerKnownSecret } from '../secret-redaction.js'
import { MEMORY_EVENT_KINDS, type MemoryEventInput, type NormalizedCall } from '../../../../shared/memory-log.js'

let TMP = ''
const prevDir = process.env.CC_MEMORY_DIR

beforeAll(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-store-'))
})
afterAll(() => {
  closeMemoryStore()
  clearRegisteredSecretsForTests()
  if (prevDir === undefined) delete process.env.CC_MEMORY_DIR
  else process.env.CC_MEMORY_DIR = prevDir
  fs.rmSync(TMP, { recursive: true, force: true })
})

let n = 0
beforeEach(() => {
  closeMemoryStore()
  process.env.CC_MEMORY_DIR = path.join(TMP, `run-${++n}`)
})

const ev = (over: Partial<MemoryEventInput> = {}): MemoryEventInput => ({
  uid: `test:${Math.random().toString(36).slice(2)}`,
  occurred_at: '2026-12-01T10:00:00Z',
  kind: 'card.status',
  actor_type: 'system',
  title: 'Card moved to review',
  body: '',
  ...over,
})

/** A raw read-write handle with the same pragmas the store uses (to attack the tables directly). */
function rawHandle(ws: string): Database.Database {
  const db = new Database(memoryFilePath(ws))
  applyMemoryPragmas(db)
  return db
}

const count = (db: Database.Database, sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n

function call(over: Partial<NormalizedCall> = {}): NormalizedCall {
  return {
    uid: `granola:not_${Math.random().toString(36).slice(2)}`,
    source: 'granola',
    title: 'Weekly ops sync',
    started_at: '2026-12-02T15:00:00Z',
    ended_at: '2026-12-02T15:42:10Z',
    meeting_type: 'client',
    company: 'Example Corp',
    company_key: 'example.com',
    attendees: [{ name: 'Dana Example', email: 'dana@example.com', side: 'external' }],
    source_url: 'https://notes.example.com/d/abc',
    consent_basis: 'recording disclosed in invite',
    segments: [
      { seq: 0, speaker: 'Sam Host', speaker_label: 'microphone', side: 'internal', start: '2026-12-02T15:00:04Z', end: '2026-12-02T15:00:11Z', text: 'Thanks for joining, let us review the onboarding timeline.' },
      { seq: 1, speaker: 'Dana Example', speaker_label: 'speaker', side: 'external', start: '2026-12-02T15:14:32Z', end: '2026-12-02T15:14:40Z', text: 'We need the warehouse integration before the holidays.' },
    ],
    links: { card_ids: [902150] },
    ingested_by: 'test',
    ...over,
  }
}

describe('appendEvents — insert', () => {
  it('creates the workspace file (0600 in a 0700 folder) and stores the row with its fields', () => {
    const [r] = appendEvents('alpha', [ev({
      uid: 'objective_events:1', occurred_at: '2026-12-01T05:00:00-05:00', card_id: 902180, session_id: 'cc-902180-1',
      actor: 'operation-kit-dev', actor_type: 'bot', body: 'Moved from working to review', meta: { from: 'working', to: 'review' },
      raw_ref: 'table:objective_events#1',
    })])
    expect(r).toMatchObject({ inserted: true, uid: 'objective_events:1' })
    const file = memoryFilePath('alpha')
    expect(file).toBe(path.join(process.env.CC_MEMORY_DIR!, 'alpha.db'))
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)
    const row = withMemoryReader('alpha', db => db.prepare('SELECT * FROM events WHERE id = ?').get(r.id), null) as Record<string, unknown>
    expect(row).toMatchObject({
      uid: 'objective_events:1', occurred_at: '2026-12-01T10:00:00.000Z', kind: 'card.status', actor_type: 'bot',
      actor: 'operation-kit-dev', card_id: 902180, session_id: 'cc-902180-1', body: 'Moved from working to review',
      body_truncated: 0, raw_ref: 'table:objective_events#1', redactions: 0, supersedes: null, schema_v: 1,
    })
    expect(JSON.parse(row.meta as string)).toEqual({ from: 'working', to: 'review' })
    expect(row.body_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(row.recorded_at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/)
  })

  it('card_latest view reports the newest status per card', () => {
    appendEvents('alpha', [
      ev({ card_id: 7, occurred_at: '2026-12-01T01:00:00Z', meta: { to: 'working' } }),
      ev({ card_id: 7, occurred_at: '2026-12-01T03:00:00Z', meta: { to: 'review' } }),
      ev({ card_id: 7, occurred_at: '2026-12-01T02:00:00Z', meta: { to: 'queue' } }),
    ])
    const r = withMemoryReader('alpha', db => db.prepare('SELECT * FROM card_latest WHERE card_id = 7').get(), null)
    expect(r).toEqual({ card_id: 7, last_at: '2026-12-01T03:00:00.000Z', status: 'review' })
  })

  it('validates the whole batch first: one bad event writes nothing', () => {
    appendEvents('alpha', [ev()])
    const before = withMemoryReader('alpha', db => count(db, 'SELECT count(*) n FROM events'), 0)
    expect(() => appendEvents('alpha', [ev(), ev({ kind: 'card.made_up' as never })])).toThrow(/unknown event kind/)
    expect(() => appendEvents('alpha', [ev(), ev({ actor_type: 'robot' as never })])).toThrow(/actor_type/)
    expect(() => appendEvents('alpha', [ev(), ev({ occurred_at: 'yesterday' })])).toThrow(/valid time/)
    expect(() => appendEvents('alpha', [ev(), ev({ uid: '' })])).toThrow(/uid/)
    expect(withMemoryReader('alpha', db => count(db, 'SELECT count(*) n FROM events'), 0)).toBe(before)
  })

  it('every kind in MEMORY_EVENT_KINDS is accepted by the file kind it belongs to', () => {
    for (const kind of MEMORY_EVENT_KINDS) {
      const isChat = kind.startsWith('chat.') || kind.startsWith('bot.')
      const target = isChat ? { kind: 'person' as const, userId: 1 } : 'alpha'
      expect(appendEvents(target, [ev({ kind })])[0].inserted).toBe(true)
    }
  })
})

describe('appendEvents — uniqueness (uid is the idempotency key)', () => {
  it('a repeated uid is ignored, returns the existing id, and never changes the stored row', () => {
    const [a] = appendEvents('alpha', [ev({ uid: 'activity_log:42', body: 'original text' })])
    const [b] = appendEvents('alpha', [ev({ uid: 'activity_log:42', body: 'different text' })])
    expect(b).toEqual({ id: a.id, inserted: false, uid: 'activity_log:42' })
    withMemoryReader('alpha', db => {
      expect(count(db, `SELECT count(*) n FROM events WHERE uid = 'activity_log:42'`)).toBe(1)
      expect((db.prepare('SELECT body FROM events WHERE id = ?').get(a.id) as { body: string }).body).toBe('original text')
      expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'different'`)).toBe(0)
    }, null)
  })

  it('duplicates inside one batch insert once', () => {
    const r = appendEvents('alpha', [ev({ uid: 'dup:1' }), ev({ uid: 'dup:1' }), ev({ uid: 'dup:2' })])
    expect(r.map(x => x.inserted)).toEqual([true, false, true])
    expect(r[0].id).toBe(r[1].id)
  })

  it('the database itself enforces UNIQUE(uid) for a plain INSERT', () => {
    appendEvents('alpha', [ev({ uid: 'u:1' })])
    const db = rawHandle('alpha')
    expect(() => db.prepare(`INSERT INTO events (uid, occurred_at, kind, actor_type) VALUES ('u:1','2026-01-01T00:00:00Z','card.status','system')`).run())
      .toThrow(/UNIQUE constraint failed: events.uid/)
    db.close()
  })
})

describe('append-only — the database refuses every way of changing a stored row', () => {
  function seeded() {
    const [r] = appendEvents('alpha', [ev({ uid: 'keep:1', title: 'original title', body: 'original pineapple body' })])
    const c = appendCall('alpha', call({ uid: 'granola:keep' }))
    return { id: r.id, callId: c.call_id, db: rawHandle('alpha') }
  }

  it('UPDATE on events / calls / call_segments / call_links aborts', () => {
    const { id, callId, db } = seeded()
    expect(() => db.prepare(`UPDATE events SET body = 'rewritten' WHERE id = ?`).run(id)).toThrow(/events is append-only/)
    expect(() => db.prepare(`UPDATE calls SET title = 'x' WHERE id = ?`).run(callId)).toThrow(/calls is append-only/)
    expect(() => db.prepare(`UPDATE call_segments SET text = 'x' WHERE call_id = ?`).run(callId)).toThrow(/call_segments is append-only/)
    expect(() => db.prepare(`UPDATE call_links SET card_id = 1 WHERE call_id = ?`).run(callId)).toThrow(/call_links is append-only/)
    db.close()
  })

  it('DELETE without a purge grant aborts on all four tables', () => {
    const { id, callId, db } = seeded()
    expect(() => db.prepare(`DELETE FROM events WHERE id = ?`).run(id)).toThrow(/purge not recorded/)
    expect(() => db.prepare(`DELETE FROM call_links WHERE call_id = ?`).run(callId)).toThrow(/purge not recorded/)
    expect(() => db.prepare(`DELETE FROM call_segments WHERE call_id = ?`).run(callId)).toThrow(/purge not recorded/)
    expect(() => db.prepare(`DELETE FROM calls WHERE id = ?`).run(callId)).toThrow(/purge not recorded/)
    db.close()
  })

  it('INSERT OR REPLACE / REPLACE INTO on an existing uid aborts (recursive_triggers is on)', () => {
    const { id, db } = seeded()
    expect(db.pragma('recursive_triggers', { simple: true })).toBe(1)
    const values = `('keep:1','2026-01-01T00:00:00Z','card.status','system','swapped title','swapped mango body')`
    expect(() => db.prepare(`INSERT OR REPLACE INTO events (uid, occurred_at, kind, actor_type, title, body) VALUES ${values}`).run())
      .toThrow(/append-only/)
    expect(() => db.prepare(`REPLACE INTO events (uid, occurred_at, kind, actor_type, title, body) VALUES ${values}`).run())
      .toThrow(/append-only/)
    expect(() => db.prepare(`INSERT INTO events (uid, occurred_at, kind, actor_type, body) VALUES ('keep:1','2026-01-01T00:00:00Z','card.status','system','x') ON CONFLICT(uid) DO UPDATE SET body = excluded.body`).run())
      .toThrow(/append-only/)
    const row = db.prepare('SELECT body FROM events WHERE id = ?').get(id) as { body: string }
    expect(row.body).toBe('original pineapple body')
    expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'mango'`)).toBe(0)
    expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'pineapple'`)).toBe(1)
    db.close()
  })

  it('why the pragma matters: WITHOUT recursive_triggers a REPLACE would slip past the DELETE trigger', () => {
    const { db } = seeded()
    db.close()
    const bare = new Database(memoryFilePath('alpha'))
    bare.pragma('recursive_triggers = OFF')
    const r = bare.prepare(`INSERT OR REPLACE INTO events (uid, occurred_at, kind, actor_type, body) VALUES ('keep:1','2026-01-01T00:00:00Z','card.status','system','swapped')`).run()
    expect(r.changes).toBe(1) // the hole the store closes by always turning the pragma on
    bare.close()
  })

  it('a recorded purge (grant + delete in one transaction) is the only delete that goes through, and it leaves FTS clean', () => {
    const { id, db } = seeded()
    db.transaction(() => {
      db.prepare(`INSERT INTO purge_grants (target) VALUES (?)`).run(`events:${id}`)
      db.prepare(`DELETE FROM events WHERE id = ?`).run(id)
      db.prepare(`DELETE FROM purge_grants`).run()
    })()
    expect(count(db, `SELECT count(*) n FROM events WHERE id = ${id}`)).toBe(0)
    expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'pineapple'`)).toBe(0)
    expect(count(db, `SELECT count(*) n FROM purge_grants`)).toBe(0)
    db.close()
  })

  it('a read-only reader cannot write at all', () => {
    seeded().db.close()
    const r = openMemoryReader('alpha')!
    expect(() => r.prepare(`INSERT INTO events (uid, occurred_at, kind, actor_type) VALUES ('ro:1','2026-01-01T00:00:00Z','card.status','system')`).run())
      .toThrow(/readonly|query_only|read-only|attempt to write/i)
    r.close()
  })

  it('a correction is a NEW row that points at the old one; the old row is untouched', () => {
    const [old] = appendEvents('alpha', [ev({ uid: 'fact:1', body: 'Neon is on' })])
    const [fix] = appendEvents('alpha', [ev({ uid: 'fact:1:fix', body: 'Neon is off', supersedes: old.id })])
    withMemoryReader('alpha', db => {
      expect(db.prepare('SELECT body, supersedes FROM events WHERE id = ?').get(old.id)).toEqual({ body: 'Neon is on', supersedes: null })
      expect(db.prepare('SELECT body, supersedes FROM events WHERE id = ?').get(fix.id)).toEqual({ body: 'Neon is off', supersedes: old.id })
    }, null)
    expect(() => appendEvents('alpha', [ev({ supersedes: 999_999 })])).toThrow(/supersedes 999999 names no event/)
  })
})

describe('workspace isolation', () => {
  it('a reader on workspace A never returns workspace B rows — plain queries or FTS', () => {
    appendEvents('alpha', [ev({ uid: 'a:1', title: 'alpha onboarding', body: 'kiwi shipment for alpha' })])
    appendEvents('beta', [ev({ uid: 'b:1', title: 'beta onboarding', body: 'zucchini contract for beta' })])
    withMemoryReader('alpha', db => {
      expect(count(db, 'SELECT count(*) n FROM events')).toBe(1)
      expect(count(db, `SELECT count(*) n FROM events WHERE uid = 'b:1'`)).toBe(0)
      expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'zucchini'`)).toBe(0)
      expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'onboarding'`)).toBe(1)
      expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'kiwi'`)).toBe(1)
    }, null)
    withMemoryReader('beta', db => {
      expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'kiwi'`)).toBe(0)
      expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'zucchini'`)).toBe(1)
    }, null)
  })

  it('a slug can never point at another file (traversal, restricted suffix, case, empty)', () => {
    for (const bad of ['../beta', 'beta/../alpha', 'beta.restricted', 'Beta', '', '.', 'a b', 'x'.repeat(65)]) {
      expect(() => memoryFilePath(bad), bad).toThrow(/invalid workspace slug/)
      expect(() => appendEvents(bad, [ev()]), bad).toThrow(/invalid workspace slug/)
    }
    expect(() => memoryFilePath({ kind: 'person', userId: -1 })).toThrow(/user id/)
    expect(() => memoryFilePath({ kind: 'person', userId: 1.5 })).toThrow(/user id/)
  })

  it('a workspace with no file has no rows (null reader, fallback value)', () => {
    expect(openMemoryReader('gamma')).toBeNull()
    expect(withMemoryReader('gamma', () => 'opened', 'no file')).toBe('no file')
  })

  it('bot chats only go to the person file; board kinds never go there', () => {
    expect(() => appendEvents('alpha', [ev({ kind: 'chat.user' })])).toThrow(/person's file only/)
    expect(() => appendEvents({ kind: 'person', userId: 3 }, [ev({ kind: 'card.status' })])).toThrow(/may not be written to a person file/)
    appendEvents({ kind: 'person', userId: 3 }, [ev({ kind: 'chat.user', chat_lane: '3:operation-kit-dev', body: 'private papaya question' })])
    appendEvents({ kind: 'person', userId: 4 }, [ev({ kind: 'chat.user', chat_lane: '4:operation-kit-dev', body: 'other person' })])
    expect(memoryFilePath({ kind: 'person', userId: 3 })).toBe(path.join(process.env.CC_MEMORY_DIR!, 'people', '3.db'))
    withMemoryReader({ kind: 'person', userId: 4 }, db => {
      expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'papaya'`)).toBe(0)
    }, null)
    expect(openMemoryReader('alpha')).toBeNull() // nothing reached a workspace file
  })

  it('a restricted call goes whole to <ws>.restricted.db and is invisible in <ws>.db, including segment FTS', () => {
    appendCall('alpha', call({ uid: 'granola:open', segments: [{ seq: 0, speaker: 'A', text: 'open roadmap discussion' }] }))
    const r = appendCall('alpha', call({ uid: 'granola:secret-hr', visibility: 'restricted', segments: [{ seq: 0, speaker: 'B', text: 'confidential salary review' }] }))
    expect(r.file).toEqual({ kind: 'restricted', workspace: 'alpha' })
    withMemoryReader('alpha', db => {
      expect(count(db, `SELECT count(*) n FROM calls`)).toBe(1)
      expect(count(db, `SELECT count(*) n FROM call_segments_fts WHERE call_segments_fts MATCH 'salary'`)).toBe(0)
      expect(count(db, `SELECT count(*) n FROM events WHERE kind = 'call.recorded'`)).toBe(1)
    }, null)
    withMemoryReader({ kind: 'restricted', workspace: 'alpha' }, db => {
      expect(count(db, `SELECT count(*) n FROM call_segments_fts WHERE call_segments_fts MATCH 'salary'`)).toBe(1)
      expect(count(db, `SELECT count(*) n FROM call_links`)).toBe(1)
      expect(count(db, `SELECT count(*) n FROM events WHERE kind IN ('call.recorded','call.linked')`)).toBe(2)
    }, null)
  })
})

describe('FTS indexing', () => {
  it('indexes title and body with porter stemming and diacritic folding; snippets work', () => {
    const [r] = appendEvents('alpha', [
      ev({ uid: 'f:1', title: 'Deploying the café menu', body: 'The rollout of the new pricing page finished at noon.' }),
      ev({ uid: 'f:2', title: 'Unrelated', body: 'nothing here' }),
    ])
    withMemoryReader('alpha', db => {
      const hit = (q: string) => (db.prepare(`SELECT rowid FROM events_fts WHERE events_fts MATCH ? ORDER BY rank`).all(q) as Array<{ rowid: number }>).map(x => x.rowid)
      expect(hit('deploy')).toEqual([r.id])
      expect(hit('cafe')).toEqual([r.id])
      expect(hit('title:menu')).toEqual([r.id])
      expect(hit('body:pricing')).toEqual([r.id])
      expect(hit('body:menu')).toEqual([])
      expect(hit('"pricing page"')).toEqual([r.id])
      const s = db.prepare(`SELECT snippet(events_fts, 1, '[', ']', '…', 6) s FROM events_fts WHERE events_fts MATCH 'rollout'`).get() as { s: string }
      expect(s.s).toContain('[rollout]')
      const joined = db.prepare(`SELECT e.uid FROM events_fts JOIN events e ON e.id = events_fts.rowid WHERE events_fts MATCH 'noon'`).all()
      expect(joined).toEqual([{ uid: 'f:1' }])
    }, null)
  })

  it('call segments are searchable on their own, with speaker and offset', () => {
    const c = appendCall('alpha', call())
    expect(c).toMatchObject({ inserted: true, segments: 2 })
    withMemoryReader('alpha', db => {
      const seg = db.prepare(`SELECT s.call_id, s.seq, s.speaker, s.start_ms FROM call_segments_fts f JOIN call_segments s ON s.id = f.rowid WHERE call_segments_fts MATCH 'warehouse'`).get()
      expect(seg).toEqual({ call_id: c.call_id, seq: 1, speaker: 'Dana Example', start_ms: (14 * 60 + 32) * 1000 })
      expect(count(db, `SELECT count(*) n FROM call_segments_fts WHERE call_segments_fts MATCH 'speaker:dana'`)).toBe(1)
    }, null)
  })
})

describe('appendCall', () => {
  it('writes the call, its segments, links and header events once; a repeat changes nothing', () => {
    const c = call({ uid: 'granola:not_abc123' })
    const first = appendCall('alpha', c)
    expect(first).toMatchObject({ file: { kind: 'workspace', workspace: 'alpha' }, inserted: true, segments: 2 })
    const again = appendCall('alpha', { ...c, title: 'renamed', segments: [] })
    expect(again).toMatchObject({ call_id: first.call_id, inserted: false, segments: 2, event_id: first.event_id })
    withMemoryReader('alpha', db => {
      const row = db.prepare('SELECT * FROM calls WHERE id = ?').get(first.call_id) as Record<string, unknown>
      expect(row).toMatchObject({ uid: 'granola:not_abc123', title: 'Weekly ops sync', meeting_type: 'client', segment_count: 2, visibility: 'workspace', ingested_by: 'test' })
      expect(row.transcript_sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(count(db, 'SELECT count(*) n FROM call_segments')).toBe(2)
      expect(db.prepare('SELECT action, card_id FROM call_links').all()).toEqual([{ action: 'link', card_id: 902150 }])
      const header = db.prepare(`SELECT kind, call_id, card_id, uid FROM events WHERE id = ?`).get(first.event_id)
      expect(header).toEqual({ kind: 'call.recorded', call_id: first.call_id, card_id: 902150, uid: 'call:granola:not_abc123' })
      expect(count(db, `SELECT count(*) n FROM events WHERE kind = 'call.linked' AND card_id = 902150`)).toBe(1)
    }, null)
  })

  it('a bad segment rolls the whole call back', () => {
    expect(() => appendCall('alpha', call({ uid: 'granola:bad', segments: [{ seq: 0, text: 'a' }, { seq: 0, text: 'b' }] }))).toThrow(/UNIQUE/)
    expect(() => appendCall('alpha', call({ uid: 'granola:bad2', meeting_type: 'party' as never }))).toThrow(/CHECK/)
    withMemoryReader('alpha', db => expect(count(db, 'SELECT count(*) n FROM calls')).toBe(0), null)
  })
})

describe('body caps and redaction on write', () => {
  it('caps a message body at the body cap, keeping a hash of the full text', () => {
    const big = 'a'.repeat(40_000)
    const out = capBody(big, 'session.assistant', { body: 32_000, toolResult: 8_000 })
    expect(out.body.length).toBe(32_000)
    expect(out.truncated).toBe(true)
    expect(out.sha).toMatch(/^[0-9a-f]{64}$/)
  })

  it('keeps the head and the last 1,000 chars of a tool result', () => {
    const big = 'H'.repeat(10_000) + 'T'.repeat(1_000)
    const out = capBody(big, 'session.tool_result', { body: 32_000, toolResult: 8_000 })
    expect(out.truncated).toBe(true)
    expect(out.body.length).toBeLessThanOrEqual(8_000)
    expect(out.body.endsWith('T'.repeat(1_000))).toBe(true)
    expect(out.body.startsWith('HHH')).toBe(true)
    expect(out.body).toMatch(/chars cut/)
  })

  it('stores a capped body with body_truncated = 1 through appendEvents (default caps)', () => {
    const [r] = appendEvents('alpha', [ev({ kind: 'session.tool_result', body: 'x'.repeat(20_000) })])
    withMemoryReader('alpha', db => {
      const row = db.prepare('SELECT length(body) len, body_truncated FROM events WHERE id = ?').get(r.id) as { len: number; body_truncated: number }
      expect(row.body_truncated).toBe(1)
      expect(row.len).toBeLessThanOrEqual(8_000)
    }, null)
  })

  it('redacts a known secret value from title, body, nested meta and segments before the row exists (and from FTS)', () => {
    const placeholder = 'placeholder-not-a-real-value-q7z3'
    registerKnownSecret('EXAMPLE_TEST_KEY', placeholder)
    const [r] = appendEvents('alpha', [ev({
      title: `key ${placeholder}`,
      body: `the key is ${placeholder} ok`,
      meta: { args: { headers: { 'x-api-key': placeholder } } },
    })])
    appendCall('alpha', call({ uid: 'granola:read-aloud', segments: [{ seq: 0, text: `reading it out: ${placeholder}` }] }))
    const file = fs.readFileSync(memoryFilePath('alpha')).toString('latin1')
    withMemoryReader('alpha', db => {
      const row = db.prepare('SELECT title, body, meta, redactions FROM events WHERE id = ?').get(r.id) as Record<string, string | number>
      expect(row.body).toBe('the key is [REDACTED:EXAMPLE_TEST_KEY] ok')
      expect(row.title).toContain('[REDACTED:EXAMPLE_TEST_KEY]')
      // obj 902181: the store now runs the hardened §7 redactor, which replaces a
      // credential-named field (x-api-key) whole, whatever its value.
      expect(JSON.parse(row.meta as string).args.headers['x-api-key']).toBe('[REDACTED:SECRET_FIELD]')
      expect(row.redactions).toBe(3)
      const all = JSON.stringify(db.prepare('SELECT * FROM events').all()) + JSON.stringify(db.prepare('SELECT * FROM call_segments').all())
      expect(all).not.toContain(placeholder)
      expect(count(db, `SELECT count(*) n FROM events_fts WHERE events_fts MATCH '"q7z3"'`)).toBe(0)
      expect(count(db, `SELECT count(*) n FROM call_segments_fts WHERE call_segments_fts MATCH '"q7z3"'`)).toBe(0)
    }, null)
    expect(file).not.toContain(placeholder)
    clearRegisteredSecretsForTests()
  })
})

describe('ensureMemoryFile', () => {
  it('creates and migrates an empty file without writing a row', () => {
    const p = ensureMemoryFile({ kind: 'restricted', workspace: 'alpha' })
    expect(p).toBe(path.join(process.env.CC_MEMORY_DIR!, 'alpha.restricted.db'))
    withMemoryReader({ kind: 'restricted', workspace: 'alpha' }, db => expect(count(db, 'SELECT count(*) n FROM events')).toBe(0), null)
  })
})
