/**
 * The index layer (obj 902186, EVENT-LOG-MEMORY.md §9): entity pointers and
 * digests derived from a fixture event log.
 *
 * What these tests prove (the card's acceptance criteria):
 *   1. From a fixture log the indexer produces entity and digest records that
 *      cite the CORRECT source event / segment ids.
 *   2. Rebuilding from the same log is idempotent: no duplicate entities, the
 *      same pointers and the same digests every time.
 *   3. A workspace A rebuild cannot include workspace B events (same card id in
 *      both files on purpose).
 *   4. The log is authoritative: deleting or never building the index leaves
 *      every event queryable, the checker reports the disagreement, and
 *      regenerating restores exactly the index the log implies (also after a
 *      tampered index or a recorded purge).
 *
 * Every value is a placeholder; nothing here is a real credential.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { appendCall, appendEvents, closeMemoryStore, memoryFilePath, withMemoryReader } from './store.js'
import { applyMemoryPragmas } from './schema.js'
import {
  INDEX_VERSION,
  DIGEST_MAX_CHARS,
  cardMentions,
  checkIndex,
  extractCallRefs,
  indexableMemoryFiles,
  personKey,
  prMentions,
  rebuildIndex,
  reconcileIndex,
  refreshAllIndexes,
  refreshIndex,
} from './index-layer.js'
import { searchMemory, type MemoryScope } from './search.js'
import { parseCites } from '../../../../shared/memory-cite.js'
import type { MemoryEventInput } from '../../../../shared/memory-log.js'

const A = 'alpha'
const B = 'beta'

let TMP = ''
const prevDir = process.env.CC_MEMORY_DIR
beforeAll(() => { TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-index-')) })
afterAll(() => {
  closeMemoryStore()
  if (prevDir === undefined) delete process.env.CC_MEMORY_DIR
  else process.env.CC_MEMORY_DIR = prevDir
  fs.rmSync(TMP, { recursive: true, force: true })
})

let run = 0
let n = 0
const ev = (over: Partial<MemoryEventInput>): MemoryEventInput => ({
  uid: `idx:${++n}`, occurred_at: '2026-12-01T09:00:00Z', kind: 'card.status', actor_type: 'system', title: '', body: '', ...over,
})

interface Fixture {
  a: number[]
  b: number[]
  callA: number
  headerA: number
  segsA: number[]
  linkEventA: number
  callB: number
}

function seed(): Fixture {
  const a = appendEvents(A, [
    /* 0 */ ev({ kind: 'card.audit', actor_type: 'person', actor: 'user:3', card_id: 501, title: 'Card #501 audit', meta: { title_snapshot: 'Fix the deploy lock', from: 'queue', to: 'working' } }),
    /* 1 */ ev({ kind: 'session.prompt', actor: 'server', card_id: 501, session_id: 'cc-501-1', occurred_at: '2026-12-01T09:01:00Z', title: 'Session brief', body: '# Fix the deploy lock\nMore detail below.' }),
    /* 2 */ ev({ kind: 'session.tool_call', actor_type: 'worker', card_id: 501, session_id: 'cc-501-1', occurred_at: '2026-12-01T09:02:00Z', title: 'Tool Bash', meta: { tool: 'Bash' } }),
    /* 3 */ ev({ kind: 'session.tool_call', actor_type: 'worker', card_id: 501, session_id: 'cc-501-1', occurred_at: '2026-12-01T09:03:00Z', title: 'Tool Bash', meta: { tool: 'Bash' } }),
    /* 4 */ ev({ kind: 'session.tool_call', actor_type: 'worker', card_id: 501, session_id: 'cc-501-1', occurred_at: '2026-12-01T09:04:00Z', title: 'Tool Edit', meta: { tool: 'Edit' } }),
    /* 5 */ ev({ kind: 'card.pr', actor: 'board', card_id: 501, occurred_at: '2026-12-01T09:10:00Z', title: 'Card #501 PR #77 linked (open)', meta: { pr_url: 'https://github.com/o/r/pull/77', pr_number: 77, to: 'open' } }),
    /* 6 */ ev({ kind: 'session.end', actor_type: 'worker', actor: 'cc-501-1', card_id: 501, session_id: 'cc-501-1', occurred_at: '2026-12-01T09:15:00Z', title: 'Session ended', body: 'Fixed the lock and opened PR 77.', meta: { is_error: false, num_turns: 12 } }),
    /* 7 */ ev({ kind: 'card.status', actor: 'board', card_id: 501, occurred_at: '2026-12-01T09:20:00Z', title: 'Card #501 moved working → review', meta: { from: 'working', to: 'review' } }),
    /* 8 */ ev({ kind: 'card.verdict', actor: 'board', card_id: 501, occurred_at: '2026-12-01T09:30:00Z', title: 'Card #501 AI review verdict: pass', meta: { to: 'pass' } }),
    /* 9 */ ev({ kind: 'decision.raised', actor_type: 'bot', actor: 'bot:dev', card_id: 501, decision_id: 9, occurred_at: '2026-12-01T10:00:00Z', title: 'Merge PR 77 today?' }),
    /* 10 */ ev({ kind: 'decision.decided', actor_type: 'person', actor: 'user:3', card_id: 501, decision_id: 9, occurred_at: '2026-12-01T10:30:00Z', title: 'Decided', meta: { chosen: 'A', chosen_label: 'Merge now' } }),
    /* 11 */ ev({ kind: 'rule.set', actor_type: 'person', actor: 'user:3', occurred_at: '2026-12-01T11:00:00Z', title: 'Rule (owner)', body: 'Always attach screenshots to UI PRs', meta: { subject: 'always attach screenshots to ui prs', scope: 'workspace', author: 'owner' } }),
  ])
  const [retire, setting] = appendEvents(A, [
    /* 12 */ ev({ kind: 'rule.retired', actor_type: 'person', actor: 'user:3', occurred_at: '2026-12-02T08:00:00Z', title: 'Rule retired (owner)', supersedes: a[11].id, meta: { scope: 'workspace', author: 'owner' } }),
    /* 13 */ ev({ kind: 'setting.changed', actor_type: 'person', actor: 'user:3', occurred_at: '2026-12-02T09:00:00Z', title: 'neon switch changed', body: 'See #502 and PR #78; ignore issue #4, a&#123; and x#5.' }),
  ])
  const call = appendCall(A, {
    uid: 'upload:acme', source: 'upload', title: 'Acme weekly', started_at: '2026-12-01T15:00:00Z', meeting_type: 'client',
    company: 'Acme', company_key: 'acme.com', ingested_by: 'test',
    attendees: [{ name: 'Dana Reed', email: 'Dana@Acme.com', side: 'external', speaker_labels: ['Speaker 1'] }, { name: 'Sam', side: 'internal' }],
    segments: [
      { seq: 0, speaker: 'Dana Reed', speaker_label: 'Speaker 1', side: 'external', start: '2026-12-01T15:00:05Z', text: 'Thanks for joining' },
      { seq: 1, speaker: 'Sam', side: 'internal', start: '2026-12-01T15:02:00Z', text: 'Pricing looks fine to us' },
      { seq: 2, speaker_label: 'Speaker 1', side: 'external', start: '2026-12-01T15:14:32Z', text: 'We agreed to send the proposal by Friday' },
    ],
    links: { card_ids: [501] },
  })
  const b = appendEvents(B, [
    ev({ kind: 'card.status', actor_type: 'person', actor: 'user:9', card_id: 501, occurred_at: '2026-12-01T12:00:00Z', title: 'beta only zanzibar', body: 'See #777 and PR #99', meta: { to: 'done' } }),
  ])
  const callB = appendCall(B, {
    uid: 'upload:beta', source: 'upload', title: 'Beta kickoff', started_at: '2026-12-01T16:00:00Z', meeting_type: 'prospect',
    company: 'Beta Co', company_key: 'betaco.com', ingested_by: 'test', attendees: [{ name: 'Pat', email: 'pat@betaco.com' }],
    segments: [{ seq: 0, speaker: 'Pat', text: 'zanzibar pricing' }],
  })
  const segsA = withMemoryReader(A, db => (db.prepare('SELECT id FROM call_segments WHERE call_id = ? ORDER BY seq').all(call.call_id) as Array<{ id: number }>).map(r => r.id), [])
  const linkEventA = withMemoryReader(A, db => (db.prepare(`SELECT id FROM events WHERE kind = 'call.linked' AND call_id = ?`).get(call.call_id) as { id: number }).id, 0)
  return {
    a: [...a.map(r => r.id), retire.id, setting.id], b: b.map(r => r.id),
    callA: call.call_id, headerA: call.event_id, segsA, linkEventA, callB: callB.call_id,
  }
}

let fx: Fixture
beforeEach(() => {
  closeMemoryStore()
  process.env.CC_MEMORY_DIR = path.join(TMP, `run-${++run}`)
  fx = seed()
})

// ── helpers ─────────────────────────────────────────────────────────────────

interface RefRow { entity_kind: string; entity_key: string; event_id: number; segment_id: number; call_id: number | null; at: string; role: string; label: string | null }
interface DigestRow { id: number; scope: string; scope_key: string; summary: string; cites: string; through_event_id: number; superseded_by: number | null }

const refs = (ws: string, kind?: string, key?: string): RefRow[] => withMemoryReader(ws, db => {
  if (!kind) return db.prepare('SELECT * FROM entity_refs ORDER BY entity_kind, entity_key, event_id, segment_id').all() as RefRow[]
  return db.prepare('SELECT * FROM entity_refs WHERE entity_kind = ? AND entity_key = ? ORDER BY event_id, segment_id').all(kind, key) as RefRow[]
}, [])
const eventIds = (rows: RefRow[]) => rows.filter(r => r.event_id > 0).map(r => r.event_id).sort((x, y) => x - y)
const segmentIds = (rows: RefRow[]) => rows.filter(r => r.segment_id > 0).map(r => r.segment_id).sort((x, y) => x - y)
const sorted = (xs: number[]) => [...xs].sort((x, y) => x - y)

const digests = (ws: string, all = false): DigestRow[] => withMemoryReader(ws, db =>
  db.prepare(`SELECT * FROM digests ${all ? '' : 'WHERE superseded_by IS NULL'} ORDER BY scope, scope_key, id`).all() as DigestRow[], [])
const digest = (ws: string, scope: string, key: string): DigestRow | undefined => digests(ws).find(d => d.scope === scope && d.scope_key === key)
const citedIds = (d: DigestRow, kind: 'event' | 'segment') => (JSON.parse(d.cites) as Array<{ kind: string; id: number }>).filter(c => c.kind === kind).map(c => c.id)

/** The current index content of a file, without the row ids and times a rebuild may change. */
const snapshot = (ws: string) => ({
  refs: refs(ws).map(r => JSON.stringify(r)),
  digests: digests(ws).map(d => JSON.stringify([d.scope, d.scope_key, d.summary, d.cites, d.through_event_id])),
})

/** Every sentence ends with a cite, nothing follows the last cite, every cite parses. */
function expectFullyCited(summary: string): void {
  expect(summary.length).toBeGreaterThan(0)
  expect(summary.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS)
  const cites = parseCites(summary)
  expect(cites.length).toBeGreaterThan(0)
  for (const c of cites) expect(c.errors).toEqual([])
  expect(summary.trimEnd().endsWith(']')).toBe(true)
  // Text between two cites is one sentence ending in a period, then its cite.
  let prev = 0
  for (const c of cites) {
    const sentence = summary.slice(prev, c.start).trim()
    expect(sentence).toMatch(/\.$/)
    expect(sentence).not.toContain('[src:')
    prev = c.end
  }
}

/** Every `ev N` in the summary is an event of this file and is listed in `cites`. */
function expectCitesResolve(ws: string, d: DigestRow): void {
  const listed = new Set(citedIds(d, 'event'))
  for (const c of parseCites(d.summary)) {
    for (const r of c.refs) {
      if (r.kind !== 'event') continue
      expect(listed.has(r.id), `ev ${r.id} in the text is in cites`).toBe(true)
      expect(withMemoryReader(ws, db => !!db.prepare('SELECT 1 FROM events WHERE id = ?').get(r.id), false)).toBe(true)
    }
  }
}

function rawHandle(ws: string): Database.Database {
  const db = new Database(memoryFilePath(ws))
  applyMemoryPragmas(db)
  return db
}

// ── 1. Correct pointers and cites ───────────────────────────────────────────

describe('entity index: every pointer names the right source row', () => {
  beforeEach(() => { rebuildIndex(A) })

  it('cards: the card id on an event, plus `#N` mentions (not PR / issue / entity numbers)', () => {
    const card501 = withMemoryReader(A, db => (db.prepare('SELECT id FROM events WHERE card_id = 501').all() as Array<{ id: number }>).map(r => r.id), [])
    expect(card501).toEqual(expect.arrayContaining([fx.a[0], fx.a[5], fx.a[6], fx.a[10], fx.headerA, fx.linkEventA]))
    expect(eventIds(refs(A, 'card', '501'))).toEqual(sorted(card501))
    expect(refs(A, 'card', '501').find(r => r.event_id === fx.a[0])?.label).toBe('Fix the deploy lock')
    const mention = refs(A, 'card', '502')
    expect(eventIds(mention)).toEqual([fx.a[13]])
    expect(mention[0].role).toBe('mention')
    for (const bogus of ['4', '5', '123', '78', '77']) expect(refs(A, 'card', bogus)).toEqual([])
  })

  it('PRs: meta.pr_number and `PR 77` / `PR #78` mentions', () => {
    expect(eventIds(refs(A, 'pr', '77'))).toEqual(sorted([fx.a[5], fx.a[6], fx.a[9]]))
    expect(refs(A, 'pr', '77').find(r => r.event_id === fx.a[5])?.role).toBe('subject')
    expect(eventIds(refs(A, 'pr', '78'))).toEqual([fx.a[13]])
  })

  it('decisions and rules (a retire with no text of its own joins the rule it ends)', () => {
    const dec = refs(A, 'decision', '9')
    expect(eventIds(dec)).toEqual(sorted([fx.a[9], fx.a[10]]))
    expect(dec.find(r => r.event_id === fx.a[9])?.label).toBe('Merge PR 77 today?')
    const rule = refs(A, 'rule', 'always attach screenshots to ui prs')
    expect(eventIds(rule)).toEqual(sorted([fx.a[11], fx.a[12]]))
    expect(rule.find(r => r.event_id === fx.a[11])?.label).toBe('Always attach screenshots to UI PRs')
  })

  it('people: person actors, call attendees (by email) and each speaker turn (speaker labels resolved)', () => {
    expect(eventIds(refs(A, 'person', 'user:3'))).toEqual(sorted([fx.a[0], fx.a[10], fx.a[11], fx.a[12], fx.a[13]]))
    const dana = refs(A, 'person', 'dana@acme.com')
    expect(eventIds(dana)).toEqual([fx.headerA])
    expect(dana.find(r => r.event_id === fx.headerA)?.role).toBe('attendee')
    // seq 2 carries only "Speaker 1"; the attendee's speaker_labels resolve it to Dana.
    expect(segmentIds(dana)).toEqual(sorted([fx.segsA[0], fx.segsA[2]]))
    const seg2 = dana.find(r => r.segment_id === fx.segsA[2])
    expect(seg2).toMatchObject({ role: 'speaker', call_id: fx.callA, at: '2026-12-01T15:14:32.000Z', label: 'Dana Reed' })
    const sam = refs(A, 'person', 'name:sam')
    expect(eventIds(sam)).toEqual([fx.headerA])
    expect(segmentIds(sam)).toEqual([fx.segsA[1]])
    // Bots and workers are not people.
    expect([...new Set(refs(A).filter(r => r.entity_kind === 'person').map(r => r.entity_key))].sort()).toEqual(['dana@acme.com', 'name:sam', 'user:3'])
  })

  it('companies: the call header event', () => {
    const acme = refs(A, 'company', 'acme.com')
    expect(acme).toEqual([expect.objectContaining({ event_id: fx.headerA, segment_id: 0, call_id: fx.callA, role: 'subject', label: 'Acme' })])
  })

  it('the entities view gives one row per entity with counts and first / last seen', () => {
    const rows = withMemoryReader(A, db => db.prepare(`SELECT * FROM entities WHERE entity_kind = 'person' AND entity_key = 'dana@acme.com'`).all(), [])
    expect(rows).toEqual([expect.objectContaining({ label: 'Dana Reed', refs: 3, first_at: '2026-12-01T15:00:00.000Z', last_at: '2026-12-01T15:14:32.000Z' })])
  })
})

describe('digests: short, every sentence cited, cites are the right rows', () => {
  beforeEach(() => { rebuildIndex(A) })

  it('session digest: brief, end, tools, PR, summary', () => {
    const d = digest(A, 'session', 'cc-501-1')!
    expect(d).toBeDefined()
    expectFullyCited(d.summary)
    expectCitesResolve(A, d)
    expect(d.summary).toContain('Session cc-501-1 on card #501: Fix the deploy lock.')
    expect(d.summary).toContain('Ended normally after 12 turns; tools: Bash ×2, Edit ×1.')
    expect(d.summary).toContain('PR #77 open.')
    expect(d.summary).toContain('Summary: Fixed the lock and opened PR 77.')
    expect(d.summary).toContain(`ev ${fx.a[6]}`)
    expect(citedIds(d, 'event')).toEqual(expect.arrayContaining([fx.a[1], fx.a[6], fx.a[5]]))
    expect(d.through_event_id).toBe(fx.a[6])
  })

  it('card digest: title, status, PR, verdict, session, decision, linked call', () => {
    const d = digest(A, 'card', '501')!
    expectFullyCited(d.summary)
    expectCitesResolve(A, d)
    for (const part of ['Card #501: Fix the deploy lock.', 'Status review since 2026-12-01.', 'PR #77 open.', 'AI review: pass.', '1 session ended', 'Decision 9: Merge PR 77 today? (chose Merge now).', `Linked call ${fx.callA}.`]) {
      expect(d.summary).toContain(part)
    }
    expect(citedIds(d, 'event')).toEqual(expect.arrayContaining([fx.a[0], fx.a[7], fx.a[5], fx.a[8], fx.a[6], fx.a[9], fx.a[10], fx.linkEventA]))
    expect(d.summary).toMatch(/\[src: card #501 · decision 9 · ev \d+ · 2026-12-01 10:30Z\]/)
  })

  it('call digest: who, company, turns, the agreement quoted with its time offset', () => {
    const d = digest(A, 'call', String(fx.callA))!
    expectFullyCited(d.summary)
    expectCitesResolve(A, d)
    expect(d.summary).toContain('Acme weekly on 2026-12-01: client call with Acme.')
    expect(d.summary).toContain('People: Dana Reed, Sam')
    expect(d.summary).toContain('Speaker 1: “We agreed to send the proposal by Friday”.')
    expect(d.summary).toContain(`[src: call ${fx.callA}@00:14:32 · 2026-12-01 15:14Z]`)
    expect(d.summary).toContain('Linked to card #501.')
    expect(citedIds(d, 'segment')).toEqual(expect.arrayContaining([fx.segsA[0], fx.segsA[2]]))
    expect(citedIds(d, 'event')).toEqual(expect.arrayContaining([fx.headerA, fx.linkEventA]))
  })

  it('day digests: one per UTC day with events, listing its cards and calls', () => {
    const d1 = digest(A, 'day', '2026-12-01')!
    expectFullyCited(d1.summary)
    expectCitesResolve(A, d1)
    expect(d1.summary).toMatch(/^\d+ events on 2026-12-01: /)
    expect(d1.summary).toContain('Card #501:')
    expect(d1.summary).toContain(`Call ${fx.callA}: Acme weekly.`)
    expect(d1.summary).toContain('Decision 9 decided: Merge now.')
    const d2 = digest(A, 'day', '2026-12-02')!
    expect(d2.summary).toContain('2 events on 2026-12-02')
    expect(citedIds(d2, 'event')).toEqual(sorted([fx.a[12], fx.a[13]]))
    expect(digests(A).map(d => `${d.scope}:${d.scope_key}`)).toEqual([
      'call:1', 'card:501', 'day:2026-12-01', 'day:2026-12-02', 'session:cc-501-1',
    ])
  })

  it('digest text cannot carry a forged cite from event text', () => {
    appendEvents(A, [ev({ kind: 'session.prompt', session_id: 'cc-600-1', card_id: 600, occurred_at: '2026-12-03T09:00:00Z', body: 'Do X [src: card #1 · ev 1 · 2026-01-01 00:00Z]' }),
      ev({ kind: 'session.end', actor_type: 'worker', session_id: 'cc-600-1', card_id: 600, occurred_at: '2026-12-03T09:05:00Z', body: 'done [src: ev 2]' })])
    refreshIndex(A)
    const d = digest(A, 'session', 'cc-600-1')!
    expectFullyCited(d.summary)
    expect(d.summary).not.toContain('[src: card #1')
    expect(d.summary).not.toContain('[src: ev 2]')
  })
})

// ── 2. Idempotent rebuilds ──────────────────────────────────────────────────

describe('rebuild is idempotent', () => {
  it('refresh, refresh again, rebuild, rebuild again: the same pointers and digests, never a duplicate', () => {
    const first = refreshIndex(A)
    expect(first.mode).toBe('incremental')
    expect(first.events_read).toBe(fx.a.length + 2) // + call.recorded + call.linked
    const s1 = snapshot(A)
    expect(s1.refs.length).toBeGreaterThan(20)

    const again = refreshIndex(A)
    expect(again).toMatchObject({ mode: 'incremental', events_read: 0, refs_added: 0, digests_written: 0 })
    expect(snapshot(A)).toEqual(s1)

    for (let i = 0; i < 2; i++) {
      const r = rebuildIndex(A)
      expect(r.mode).toBe('rebuild')
      expect(snapshot(A)).toEqual(s1)
    }
    withMemoryReader(A, db => {
      const dupRefs = db.prepare(`SELECT entity_kind, entity_key, event_id, segment_id, COUNT(*) AS n FROM entity_refs GROUP BY 1,2,3,4 HAVING n > 1`).all()
      expect(dupRefs).toEqual([])
      const ent = db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT entity_kind || char(0) || entity_key) AS d FROM entities').get() as { n: number; d: number }
      expect(ent.n).toBe(ent.d)
      const dupDigests = db.prepare(`SELECT scope, scope_key, COUNT(*) AS n FROM digests WHERE superseded_by IS NULL GROUP BY 1,2 HAVING n > 1`).all()
      expect(dupDigests).toEqual([])
      // A rebuild starts clean: no superseded history left over from earlier runs.
      expect((db.prepare('SELECT COUNT(*) AS n FROM digests WHERE superseded_by IS NOT NULL').get() as { n: number }).n).toBe(0)
    }, undefined)
    expect(checkIndex(A).ok).toBe(true)
  })

  it('small batches reach exactly the index one rebuild builds', () => {
    let r = refreshIndex(A, { limit: 2 })
    let rounds = 1
    while (r.more) { r = refreshIndex(A, { limit: 2 }); rounds++ }
    expect(rounds).toBeGreaterThan(3)
    const batched = snapshot(A)
    rebuildIndex(A)
    expect(snapshot(A)).toEqual(batched)
    // A rebuild that walks the log 3 events at a time builds the same index too.
    expect(rebuildIndex(A, { batch: 3 }).more).toBe(false)
    expect(snapshot(A)).toEqual(batched)
  })

  it('new events extend the index; a changed digest supersedes the old one (kept, pointing at the new row)', () => {
    refreshIndex(A)
    const before = digest(A, 'card', '501')!
    const [moved] = appendEvents(A, [ev({ kind: 'card.status', card_id: 501, occurred_at: '2026-12-03T10:00:00Z', title: 'Card #501 moved review → done', meta: { from: 'review', to: 'done' } })])
    const r = refreshIndex(A)
    expect(r).toMatchObject({ mode: 'incremental', events_read: 1 })
    const after = digest(A, 'card', '501')!
    expect(after.id).not.toBe(before.id)
    expect(after.summary).toContain('Status done since 2026-12-03.')
    expect(citedIds(after, 'event')).toContain(moved.id)
    const old = digests(A, true).find(d => d.id === before.id)!
    expect(old.superseded_by).toBe(after.id)
    expect(eventIds(refs(A, 'card', '501'))).toContain(moved.id)
    expect(checkIndex(A).ok).toBe(true)
  })
})

// ── 3. Workspace isolation ──────────────────────────────────────────────────

describe('workspace isolation', () => {
  it('rebuilding A reads only A: no B event, person, company or mention appears, and B is untouched', () => {
    rebuildIndex(A)
    const aRefs = refs(A)
    const keys = new Set(aRefs.map(r => `${r.entity_kind}:${r.entity_key}`))
    for (const k of ['person:user:9', 'person:pat@betaco.com', 'person:name:pat', 'company:betaco.com', 'card:777', 'pr:99']) expect(keys.has(k)).toBe(false)
    // Same card number in both files: A's pointers are exactly A's events of card 501.
    const aIds = new Set(withMemoryReader(A, db => (db.prepare('SELECT id FROM events').all() as Array<{ id: number }>).map(r => r.id), []))
    for (const r of aRefs) if (r.event_id) expect(aIds.has(r.event_id)).toBe(true)
    expect(JSON.stringify(digests(A))).not.toContain('zanzibar')
    expect(JSON.stringify(digests(A))).not.toContain('Beta')
    // B was never indexed.
    expect(refs(B)).toEqual([])
    expect(digests(B)).toEqual([])
    expect(withMemoryReader(B, db => db.prepare('SELECT COUNT(*) AS n FROM index_cursors').get(), null)).toEqual({ n: 0 })
  })

  it("B's own rebuild points card 501 at B's event only, and A's index stays as it was", () => {
    rebuildIndex(A)
    const aBefore = snapshot(A)
    rebuildIndex(B)
    expect(eventIds(refs(B, 'card', '501'))).toEqual(fx.b)
    expect(refs(B, 'company', 'betaco.com').map(r => r.event_id)).toEqual([withMemoryReader(B, db => (db.prepare(`SELECT id FROM events WHERE kind = 'call.recorded'`).get() as { id: number }).id, 0)])
    expect(refs(B).some(r => r.entity_key === 'acme.com' || r.entity_key === 'user:3' || r.entity_key === 'dana@acme.com')).toBe(false)
    expect(digest(B, 'card', '501')!.summary).toContain('Status done')
    expect(snapshot(A)).toEqual(aBefore)
  })

  it('refuses person files and anything that is not a workspace slug; refreshAll covers each file on its own', () => {
    expect(() => refreshIndex({ kind: 'person', userId: 3 })).toThrow(/not indexed/)
    expect(() => rebuildIndex('../beta')).toThrow(/invalid workspace slug/)
    expect(() => checkIndex('alpha/../beta')).toThrow(/invalid workspace slug/)
    expect(refreshIndex('gamma')).toMatchObject({ mode: 'missing' })
    expect(fs.existsSync(memoryFilePath('gamma'))).toBe(false) // a refresh never creates a file
    appendEvents({ kind: 'person', userId: 3 }, [ev({ kind: 'chat.user', actor_type: 'person', actor: 'user:3', title: 'hi #501' })])
    expect(indexableMemoryFiles().map(f => `${f.kind}:${f.workspace}`)).toEqual(['workspace:alpha', 'workspace:beta'])
    const results = refreshAllIndexes()
    expect(results.map(r => r.file)).toEqual(['alpha', 'beta'])
    expect(eventIds(refs(B, 'card', '501'))).toEqual(fx.b)
  })

  it('a restricted call is indexed inside the restricted file only', () => {
    const r = appendCall(A, {
      uid: 'upload:secret-board', source: 'upload', title: 'Board call', started_at: '2026-12-02T16:00:00Z', meeting_type: 'prospect',
      company: 'Hush', company_key: 'hush.io', visibility: 'restricted', ingested_by: 'test', segments: [{ seq: 0, speaker: 'Lee', text: 'confidential' }],
    })
    const restricted = { kind: 'restricted' as const, workspace: A }
    rebuildIndex(A)
    rebuildIndex(restricted)
    expect(refs(A, 'company', 'hush.io')).toEqual([])
    const hush = withMemoryReader(restricted, db => db.prepare(`SELECT * FROM entity_refs WHERE entity_kind = 'company' AND entity_key = 'hush.io'`).all() as RefRow[], [])
    expect(hush.map(x => x.event_id)).toEqual([r.event_id])
    const d = withMemoryReader(restricted, db => db.prepare(`SELECT * FROM digests WHERE scope = 'call'`).get() as DigestRow, null)!
    expect(d.summary).toContain(`[src: call r${r.call_id} · ev r${r.event_id}`)
    expect(indexableMemoryFiles().map(f => `${f.kind}:${f.workspace}`)).toContain('restricted:alpha')
  })
})

// ── 4. The log is authoritative ─────────────────────────────────────────────

describe('the log is authoritative', () => {
  const adminScope = (ws: string): MemoryScope => ({ workspace: ws, cards: { kind: 'all' }, restricted: false })

  it('with no index at all, every event is still there and searchable; the checker says the index is missing', () => {
    const count = withMemoryReader(A, db => (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n, 0)
    expect(count).toBe(fx.a.length + 2)
    expect(searchMemory(adminScope(A), { q: 'deploy lock' }).hits.length).toBeGreaterThan(0)
    const c = checkIndex(A)
    expect(c.ok).toBe(false)
    expect(c.behind).toBe(count)
    expect(c.refs.stored).toBe(0)
    expect(c.refs.missing.length).toBeGreaterThan(0)
    expect(c.digests.missing).toContain('card:501')
  })

  it('deleting the index loses nothing: events stay queryable, and regenerating restores the identical index', () => {
    rebuildIndex(A)
    const built = snapshot(A)
    const db = rawHandle(A)
    try {
      db.exec('DELETE FROM entity_refs; DELETE FROM digests; DELETE FROM index_cursors;')
      expect((db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n).toBe(fx.a.length + 2)
    } finally { db.close() }
    expect(searchMemory(adminScope(A), { q: 'proposal Friday' }).hits.map(h => h.call_id)).toContain(fx.callA)
    expect(checkIndex(A).ok).toBe(false)
    const r = reconcileIndex(A)
    expect(r.rebuilt?.mode).toBe('rebuild')
    expect(snapshot(A)).toEqual(built)
    expect(checkIndex(A).ok).toBe(true)
  })

  it('an index that disagrees with the log (a pointer to no event, an edited digest, a missing pointer) is found and replaced', () => {
    rebuildIndex(A)
    const built = snapshot(A)
    const db = rawHandle(A)
    try {
      db.prepare(`INSERT INTO entity_refs (entity_kind, entity_key, event_id, segment_id, at, role) VALUES ('company', 'invented.example', 99999, 0, '2026-12-01T00:00:00Z', 'subject')`).run()
      db.prepare(`DELETE FROM entity_refs WHERE entity_kind = 'decision'`).run()
      db.prepare(`UPDATE digests SET summary = 'Card #501 shipped to production. [src: card #501 · ev 1 · 2026-12-01 09:00Z]' WHERE scope = 'card' AND scope_key = '501'`).run()
    } finally { db.close() }
    const c = checkIndex(A)
    expect(c.ok).toBe(false)
    expect(c.refs.extra.join('\n')).toContain('invented.example')
    expect(c.refs.missing.some(k => k.startsWith('decision 9'))).toBe(true)
    expect(c.digests.mismatched).toEqual(['card:501'])
    // The incremental path alone would not notice; reconcile does, and the log wins.
    reconcileIndex(A)
    expect(snapshot(A)).toEqual(built)
    expect(refs(A, 'company', 'invented.example')).toEqual([])
  })

  it('a recorded purge makes the next refresh a rebuild: pointers and digests citing the removed row are gone', () => {
    rebuildIndex(A)
    const gone = fx.a[13] // the setting change that mentions #502 and PR #78
    expect(refs(A, 'card', '502')).toHaveLength(1)
    const db = rawHandle(A)
    try {
      db.transaction(() => {
        db.prepare('INSERT INTO purge_grants (target) VALUES (?)').run(`events:${gone}`)
        db.prepare('DELETE FROM events WHERE id = ?').run(gone)
        db.prepare(`INSERT INTO purges (target, reason, requested_by, at, rows_removed) VALUES (?, 'person_request', 'test', '2026-12-04T00:00:00Z', 1)`).run(`events:${gone}`)
        db.prepare('DELETE FROM purge_grants').run()
      })()
    } finally { db.close() }
    expect(checkIndex(A).ok).toBe(false)
    const r = refreshIndex(A)
    expect(r).toMatchObject({ mode: 'rebuild', reason: 'purge' })
    expect(refs(A, 'card', '502')).toEqual([])
    expect(refs(A, 'pr', '78')).toEqual([])
    const day2 = digest(A, 'day', '2026-12-02')!
    expect(citedIds(day2, 'event')).not.toContain(gone)
    expect(digests(A, true).some(d => citedIds(d, 'event').includes(gone))).toBe(false)
    expect(checkIndex(A).ok).toBe(true)
  })

  it('a new extractor version or a restored (shorter) log rebuilds instead of extending a stale index', () => {
    rebuildIndex(A)
    const db = rawHandle(A)
    try { db.prepare(`UPDATE index_cursors SET value = '0' WHERE key = 'version'`).run() } finally { db.close() }
    expect(refreshIndex(A)).toMatchObject({ mode: 'rebuild', reason: 'version' })
    const db2 = rawHandle(A)
    try {
      expect((db2.prepare(`SELECT value FROM index_cursors WHERE key = 'version'`).get() as { value: string }).value).toBe(String(INDEX_VERSION))
      db2.prepare(`UPDATE index_cursors SET value = '999999' WHERE key = 'events'`).run()
    } finally { db2.close() }
    expect(refreshIndex(A)).toMatchObject({ mode: 'rebuild', reason: 'log_behind_cursor' })
    expect(checkIndex(A).ok).toBe(true)
  })
})

// ── Pure helpers ────────────────────────────────────────────────────────────

describe('extraction helpers', () => {
  it('card and PR mentions', () => {
    expect(cardMentions('See #502, card #9 and (#10). Not PR #12, pull request #13, issue #14, &#123; or abc#15 or http://x/#16')).toEqual([502, 9, 10])
    expect(prMentions('PR 77, PR #78, pull request #79, https://github.com/o/r/pull/80, prefix 81')).toEqual([77, 78, 79, 80])
  })

  it('person keys', () => {
    expect(personKey('Dana@Acme.com')).toBe('dana@acme.com')
    expect(personKey('user:003')).toBe('user:3')
    expect(personKey('  Dana   Reed ')).toBe('name:dana reed')
    expect(personKey('')).toBeNull()
  })

  it('a recompany link moves the call to the corrected company', () => {
    const call = { id: 4, uid: 'u', title: 't', started_at: '2026-12-01T10:00:00Z', ended_at: null, meeting_type: 'client', company: 'Acme', company_key: 'acme.com', attendees: '[]' }
    const out = extractCallRefs(call, 40, [], [{ id: 1, call_id: 4, action: 'recompany', card_id: null, value: 'Acme Holdings', at: '2026-12-02T00:00:00Z' }])
    expect(out).toEqual([expect.objectContaining({ entity_kind: 'company', entity_key: 'acme holdings', event_id: 40, label: 'Acme Holdings' })])
  })
})
