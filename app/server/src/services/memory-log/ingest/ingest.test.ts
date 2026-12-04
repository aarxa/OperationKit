/**
 * Event-log ingest (obj 902181, docs/design/EVENT-LOG-MEMORY.md §5).
 *
 * A fixture run of one card session — the card is created, a session starts,
 * the transcript carries the brief, an owner message, model text, a tool call
 * and its result, the card moves, an approval is used, a decision is recorded,
 * a PR opens and merges, a CI check fails, a deploy lands, a setting changes and
 * the person chats with a bot — must produce the expected event rows with
 * actor, time, kind and refs. Plus: missing required fields are refused, one
 * workspace can never write into another's file, redaction runs before the row
 * exists, failures are visible and never break the user-facing action.
 *
 * Every secret-looking value below is a placeholder; nothing is a real credential.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-ingest-'))
process.env.DB_PATH = path.join(TMP, 'main.db')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
// The main DB's own write scrubber would clean the source rows first; turn it off
// here so the source tables hold the raw placeholder and the test proves the
// EVENT LOG's redactor is what keeps it out of the log.
process.env.CC_SCRUB_DB_WRITES = '0'

const { initDb, getDb } = await import('../../../db/index.js')
const { closeMemoryStore, withMemoryReader, memoryFilePath } = await import('../store.js')
const { registerKnownSecret, clearRegisteredSecretsForTests } = await import('../../secret-redaction.js')
const { runMemoryIngestOnce, memoryIngestStatus } = await import('./tick.js')
const { runTableIngester } = await import('./driver.js')
const { activityIngester, objectiveEventsIngester } = await import('./sources-board.js')
const core = await import('./core.js')
const { noteChatRemoval } = await import('./chat-hooks.js')
const { memoryLogEnabled } = await import('./settings.js')
const { recordSettingChange } = await import('../../../lib/setting-changes.js')
const { logObjectiveAudit } = await import('../../objective-audit.js')
const { clearChat, addMessage } = await import('../../agent-chat/engine.js')

type Db = ReturnType<typeof getDb>
type EvRow = { id: number; uid: string; kind: string; actor_type: string; actor: string | null; occurred_at: string; card_id: number | null; session_id: string | null; chat_lane: string | null; decision_id: number | null; title: string; body: string; raw_ref: string | null; meta: string; redactions: number }

const SECRET = 'placeholder-not-a-real-value-k9w4'
const BEARER = 'placeholderBearerValue0123456789abcdef'
const OWNER = 41
const OTHER = 42

let db: Db
let transcriptDir = ''
let alphaCard = 0
let betaCard = 0
let run = 0

beforeAll(() => {
  initDb()
  db = getDb()
  registerKnownSecret('EXAMPLE_TEST_KEY', SECRET)
  for (const [slug, name] of [['alpha', 'Alpha'], ['beta', 'Beta']]) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(slug, name)
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'admin')`).run(OWNER)
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'other', 'x', 'member')`).run(OTHER)
})

afterAll(() => {
  closeMemoryStore()
  clearRegisteredSecretsForTests()
  fs.rmSync(TMP, { recursive: true, force: true })
})

/** Each test gets fresh memory files, a fresh transcript folder and empty cursors. */
beforeEach(() => {
  closeMemoryStore()
  run++
  process.env.CC_MEMORY_DIR = path.join(TMP, `memory-${run}`)
  transcriptDir = path.join(TMP, `transcripts-${run}`)
  fs.mkdirSync(transcriptDir, { recursive: true })
  for (const t of ['memory_ingest_cursors', 'memory_ingest_errors', 'setting_changes', 'objective_events', 'objective_audit', 'activity_log',
    'session_starts', 'delegation_audit', 'external_check_remediations', 'chat_deploys', 'agent_chat_messages', 'objective_prs', 'session_command_audit']) {
    db.prepare(`DELETE FROM ${t}`).run()
  }
  db.prepare(`DELETE FROM settings WHERE key = 'memory_log_enabled'`).run()
  alphaCard = Number(db.prepare(`INSERT INTO objectives (title, workspace, project, status) VALUES ('Ship the export', 'alpha', 'demo', 'queue')`).run().lastInsertRowid)
  betaCard = Number(db.prepare(`INSERT INTO objectives (title, workspace, project, status) VALUES ('Beta only work', 'beta', 'demo', 'queue')`).run().lastInsertRowid)
})

const events = (target: string | { kind: 'person'; userId: number }): EvRow[] =>
  withMemoryReader(target as never, d => d.prepare('SELECT * FROM events ORDER BY id').all() as EvRow[], [] as EvRow[])

function writeTranscript(sid: string, lines: unknown[], tail = ''): string {
  const file = path.join(transcriptDir, `${sid}.jsonl`)
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n' + tail)
  return file
}

/** A whole card session's worth of source rows, written the way the product writes them. */
function seedCardSession(): { sid: string; decisionId: number } {
  const sid = `cc-${alphaCard}-1796300000000`
  db.prepare(`INSERT INTO session_starts (objective_id, session_id, kind, reason, actor, detail) VALUES (?, ?, 'spawn', 'owner_start', 'user:${OWNER}', 'started from the board')`).run(alphaCard, sid)
  writeTranscript(sid, [
    { type: 'prompt', title: 'Ship the export', text: 'Build the CSV export.', timestamp: '2026-12-01T10:00:00.000Z' },
    { type: 'system', subtype: 'init', cwd: '/workspace' },
    { type: 'followup', text: 'Please also add a header row.', timestamp: '2026-12-01T10:01:00.000Z', sender: { kind: 'owner', verified: true, label: 'Owner', username: 'owner' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Adding the header row now.' }, { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: `curl -H "Authorization: Bearer ${BEARER}" https://api.example.test/x` } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: `ok, key was ${SECRET}` }] } },
    { type: 'result', subtype: 'success', is_error: false, num_turns: 3, result: 'Export shipped with a header row.', total_cost_usd: 0.12, timestamp: '2026-12-01T10:05:00.000Z' },
  ])
  // Status change (trigger → objective_events) and its audit row (who + pathway).
  db.prepare(`UPDATE objectives SET status = 'working' WHERE id = ?`).run(alphaCard)
  logObjectiveAudit(db, { objectiveId: alphaCard, eventType: 'status_change', fromStatus: 'queue', toStatus: 'working', actor: `user:${OWNER}`, pathway: 'PATCH /api/objectives/:id/status', workspace: 'alpha', reason: 'owner pressed Start' })
  // An approval used under a grant, and a decision the owner made.
  db.prepare(`INSERT INTO delegation_audit (event, grant_id, objective_id, workspace, bot_name, action, actor, reason, message_excerpt) VALUES ('approval_used', 7, ?, 'alpha', 'operation-kit-dev', 'merge', 'bot:operation-kit-dev', 'grant #7', 'merge it')`).run(alphaCard)
  const decisionId = 501
  db.prepare(`INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata) VALUES ('demo', 'alpha', ?, 'decision', 'Owner decided: A', 'Chose to ship today', ?)`)
    .run(alphaCard, JSON.stringify({ kind: 'decision_decided', decision_id: decisionId, chosen: 'A', by: 'owner', reason: 'replies before the weekend', api_key: SECRET }))
  // PR opened, then merged; a CI check failed on it; a deploy landed.
  db.prepare(`INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, 'example-org/demo', 77, 'https://github.com/example-org/demo/pull/77', 'open')`).run(alphaCard)
  db.prepare(`INSERT INTO external_check_remediations (objective_id, repo, pr_number, check_name, head_sha, attempt) VALUES (?, 'example-org/demo', 77, 'unit', 'abc123def456', 1)`).run(alphaCard)
  db.prepare(`UPDATE objective_prs SET state = 'merged' WHERE objective_id = ?`).run(alphaCard)
  db.prepare(`INSERT INTO chat_deploys (user_id, username, agent_slug, workspace, message_id, from_commit, to_commit, prs_json, mode, outcome, finished_at) VALUES (?, 'owner', 'operation-kit-dev', 'alpha', 9001, 'aaa111', 'bbb222', ?, 'backend', 'deployed', '2026-12-01 10:20:00')`)
    .run(OWNER, JSON.stringify([{ pr_number: 77, objective_id: alphaCard }]))
  // A setting change, and a bot chat (person file, not a workspace file).
  recordSettingChange(db, { key: 'routines_enabled', oldValue: '1', newValue: '0', workspace: 'alpha', actor: `user:${OWNER}`, actorUserId: OWNER, via: 'test', reason: 'pausing for the migration' })
  db.prepare(`INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, 'operation-kit-dev', 'user', 'how is the export going?')`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, 'operation-kit-dev', 'assistant', 'It shipped; PR 77 merged.')`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta) VALUES (?, 'operation-kit-dev', 'user', 'queued, not sent yet', '{"queued":1}')`).run(OWNER)
  return { sid, decisionId }
}

describe('a fixture run of one card session', () => {
  it('produces the expected rows with actor, time, kind and refs', () => {
    const { sid, decisionId } = seedCardSession()
    const res = runMemoryIngestOnce(db, { transcriptDir })
    expect(res.tables.filter(t => t.failed)).toEqual([])

    const alpha = events('alpha')
    const byKind = (k: string) => alpha.filter(e => e.kind === k)
    // Every expected kind is present.
    for (const k of ['card.created', 'card.status', 'card.audit', 'session.start', 'session.prompt', 'session.followup', 'session.assistant',
      'session.tool_call', 'session.tool_result', 'session.end', 'approval.used', 'activity.decision', 'card.pr', 'ci.check', 'deploy.result', 'setting.changed']) {
      expect(byKind(k).length, k).toBeGreaterThan(0)
    }
    // WHO / WHEN / WHERE FROM on every row.
    for (const e of alpha) {
      expect(e.actor, e.uid).toBeTruthy()
      expect(e.occurred_at, e.uid).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
      expect(e.raw_ref, e.uid).toBeTruthy()
      expect(JSON.parse(e.meta).workspace, e.uid).toBe('alpha')
    }
    // Status change: from → to, on the card.
    const status = byKind('card.status')[0]
    expect(status.card_id).toBe(alphaCard)
    expect(JSON.parse(status.meta)).toMatchObject({ from: 'queue', to: 'working' })
    // The audit row says who and why.
    const audit = byKind('card.audit')[0]
    expect(audit).toMatchObject({ actor: `user:${OWNER}`, actor_type: 'person', card_id: alphaCard })
    expect(JSON.parse(audit.meta)).toMatchObject({ reason: 'owner pressed Start', pathway: 'PATCH /api/objectives/:id/status' })
    // The owner's message to the worker, with its server stamp.
    const followup = byKind('session.followup')[0]
    expect(followup).toMatchObject({ actor: 'user:owner', actor_type: 'person', session_id: sid, card_id: alphaCard, occurred_at: '2026-12-01T10:01:00.000Z' })
    expect(JSON.parse(followup.meta)).toMatchObject({ verified: true, sender_kind: 'owner', author: 'owner', rank: 1, author_basis: 'verified_owner_message' })
    // Worker rows are the worker's.
    expect(byKind('session.tool_call')[0]).toMatchObject({ actor: sid, actor_type: 'worker', title: 'Tool Bash' })
    expect(byKind('session.start')[0]).toMatchObject({ actor: `user:${OWNER}`, session_id: sid })
    // The approval and the decision: who, which card, which decision, why.
    expect(byKind('approval.used')[0]).toMatchObject({ actor: 'bot:operation-kit-dev', actor_type: 'bot', card_id: alphaCard })
    const decided = byKind('activity.decision')[0]
    expect(decided).toMatchObject({ actor: 'user:owner', actor_type: 'person', decision_id: decisionId, card_id: alphaCard })
    expect(JSON.parse(decided.meta)).toMatchObject({ kind: 'decision_decided', reason: 'replies before the weekend' })
    // PR opened then merged, CI failure, deploy outcome.
    const prs = byKind('card.pr').map(e => JSON.parse(e.meta))
    expect(prs).toEqual(expect.arrayContaining([expect.objectContaining({ to: 'open', pr_number: 77 }), expect.objectContaining({ from: 'open', to: 'merged', pr_number: 77 })]))
    expect(JSON.parse(byKind('ci.check')[0].meta)).toMatchObject({ conclusion: 'failure', check_name: 'unit', pr_number: 77 })
    expect(byKind('ci.check')[0]).toMatchObject({ actor_type: 'external', card_id: alphaCard })
    const deploy = byKind('deploy.result')[0]
    expect(deploy).toMatchObject({ actor: 'bot:operation-kit-dev', occurred_at: '2026-12-01T10:20:00.000Z' })
    expect(JSON.parse(deploy.meta)).toMatchObject({ outcome: 'deployed', to_commit: 'bbb222', source_message_id: 9001, asked_by_user_id: OWNER })
    expect(JSON.parse(byKind('setting.changed')[0].meta)).toMatchObject({ key: 'routines_enabled', old: '1', new: '0', reason: 'pausing for the migration' })

    // The chat went to the PERSON's file, never to the workspace file; the queued message is not logged.
    expect(alpha.some(e => e.kind.startsWith('chat.'))).toBe(false)
    const chat = events({ kind: 'person', userId: OWNER })
    expect(chat.map(e => e.kind)).toEqual(['chat.user', 'chat.assistant'])
    expect(chat[0]).toMatchObject({ actor: `user:${OWNER}`, actor_type: 'person', chat_lane: `${OWNER}:operation-kit-dev` })
    expect(chat[1]).toMatchObject({ actor: 'bot:operation-kit-dev', actor_type: 'bot' })
  })

  it('a second run writes nothing new (idempotent), and the cursors moved', () => {
    seedCardSession()
    runMemoryIngestOnce(db, { transcriptDir })
    const n = events('alpha').length
    const again = runMemoryIngestOnce(db, { transcriptDir })
    expect(again.tables.reduce((s, t) => s + t.written, 0)).toBe(0)
    expect(events('alpha').length).toBe(n)
    const status = memoryIngestStatus(db)
    expect(status.sources.find(s => s.source === 'objective_events')?.events_written).toBeGreaterThan(0)
    expect(status.sources.find(s => s.source === 'transcripts')?.events_written).toBeGreaterThan(0)
  })
})

describe('redaction runs before the row exists', () => {
  it('keeps a known secret, a bearer token and a credential-named field out of the stored rows, FTS and the file bytes', () => {
    seedCardSession()
    runMemoryIngestOnce(db, { transcriptDir })
    const alpha = events('alpha')
    const all = JSON.stringify(alpha)
    expect(all).not.toContain(SECRET)
    expect(all).not.toContain(BEARER)
    expect(alpha.find(e => e.kind === 'session.tool_result')!.body).toContain('[REDACTED:')
    expect(JSON.parse(alpha.find(e => e.kind === 'activity.decision')!.meta).data.api_key).toBe('[REDACTED:SECRET_FIELD]')
    expect(alpha.reduce((s, e) => s + e.redactions, 0)).toBeGreaterThanOrEqual(3)
    withMemoryReader('alpha', d => {
      expect(d.prepare(`SELECT count(*) n FROM events_fts WHERE events_fts MATCH '"k9w4"'`).get()).toEqual({ n: 0 })
    }, null)
    expect(fs.readFileSync(memoryFilePath('alpha')).toString('latin1')).not.toContain(SECRET)
    // The source row still holds it (the scrubber is off in this test), so it was the log that removed it.
    expect(String((db.prepare(`SELECT metadata FROM activity_log`).get() as { metadata: string }).metadata)).toContain(SECRET)
  })

  it('an event the redactor cannot clean is not stored, is recorded (no content), and the rest of the batch still lands', () => {
    const huge = 'x'.repeat(16 * 1024 * 1024 + 1)
    const good = { uid: 'test:good', occurred_at: '2026-12-01T10:00:00Z', kind: 'card.status' as const, actor_type: 'system' as const, actor: 'board', raw_ref: 'table:t#1', card_id: alphaCard }
    const out = core.writeRouted(db, 'test-source', [
      { file: core.wsFile('alpha'), event: good },
      { file: core.wsFile('alpha'), event: { ...good, uid: 'test:huge', body: huge } },
    ])
    expect(out).toEqual({ written: 1, errors: 1 })
    expect(events('alpha').map(e => e.uid)).toEqual(['test:good'])
    const err = db.prepare(`SELECT * FROM memory_ingest_errors WHERE uid = 'test:huge'`).get() as { code: string; error: string }
    expect(err.code).toBe('redaction:too_large')
    expect(err.error.length).toBeLessThan(400)
  })
})

describe('missing required fields are rejected', () => {
  const base = { uid: 'test:1', occurred_at: '2026-12-01T10:00:00Z', kind: 'card.status' as const, actor_type: 'system' as const, actor: 'board', raw_ref: 'table:t#1' }

  it('names every missing field', () => {
    expect(core.checkIngestEvent(base)).toEqual([])
    expect(core.checkIngestEvent({ ...base, actor: '' })).toEqual(['actor'])
    expect(core.checkIngestEvent({ ...base, actor: undefined, raw_ref: undefined })).toEqual(['actor', 'raw_ref'])
    expect(core.checkIngestEvent({ ...base, occurred_at: 'yesterday' })).toEqual(['occurred_at'])
    expect(core.checkIngestEvent({ ...base, kind: 'card.whatever' as never })).toEqual(['kind'])
    expect(core.checkIngestEvent({ ...base, actor_type: 'robot' as never })).toEqual(['actor_type'])
    expect(core.checkIngestEvent({ ...base, uid: ' ' })).toEqual(['uid'])
    expect(core.checkIngestEvent(null)).toEqual(['event is not an object'])
  })

  it('a refused event writes nothing and is recorded as a contract error', () => {
    const out = core.writeRouted(db, 'test-source', [{ file: core.wsFile('alpha'), event: { ...base, actor: undefined } }])
    expect(out).toEqual({ written: 0, errors: 1 })
    expect(events('alpha')).toEqual([])
    expect(db.prepare(`SELECT code FROM memory_ingest_errors WHERE uid = 'test:1'`).get()).toEqual({ code: 'contract' })
  })

  it('a source row without a workspace or a valid time is skipped and counted, not written', () => {
    db.prepare(`INSERT INTO activity_log (project, workspace, event_type, title, created_at) VALUES ('demo', '', 'progress', 'no workspace', '2026-12-01 10:00:00')`).run()
    db.prepare(`INSERT INTO activity_log (project, workspace, event_type, title, created_at) VALUES ('demo', 'alpha', 'progress', 'bad time', 'not a time')`).run()
    const r = runTableIngester(db, activityIngester)
    expect(r).toMatchObject({ rows: 2, written: 0, skipped: 2, failed: false })
    expect(events('alpha')).toEqual([])
  })
})

describe('the workspace wall', () => {
  it('each workspace gets only its own rows; nothing from beta reaches alpha', () => {
    db.prepare(`UPDATE objectives SET status = 'working' WHERE id IN (?, ?)`).run(alphaCard, betaCard)
    db.prepare(`INSERT INTO activity_log (project, workspace, objective_id, event_type, title, metadata) VALUES ('demo', 'beta', ?, 'milestone', 'beta secret plan', ?)`)
      .run(betaCard, JSON.stringify({ workspace: 'alpha', note: 'text inside a row cannot pick the file' }))
    runMemoryIngestOnce(db, { transcriptDir: null })
    const alpha = events('alpha')
    const beta = events('beta')
    expect(alpha.length).toBeGreaterThan(0)
    expect(beta.length).toBeGreaterThan(0)
    expect(alpha.some(e => e.card_id === betaCard)).toBe(false)
    expect(beta.some(e => e.card_id === alphaCard)).toBe(false)
    expect(JSON.stringify(alpha)).not.toContain('beta secret plan')
    expect(beta.find(e => e.kind === 'activity.milestone')?.title).toBe('beta secret plan')
    withMemoryReader('alpha', d => {
      expect(d.prepare(`SELECT count(*) n FROM events_fts WHERE events_fts MATCH 'secret'`).get()).toEqual({ n: 0 })
    }, null)
  })

  it('a stale workspace name in a source row never creates a file: it falls back to the card, else it is skipped', () => {
    db.prepare(`INSERT INTO activity_log (project, workspace, objective_id, event_type, title) VALUES ('demo', 'example-legacy', ?, 'progress', 'old default')`).run(alphaCard)
    db.prepare(`INSERT INTO activity_log (project, workspace, event_type, title) VALUES ('demo', 'example-legacy', 'progress', 'no card either')`).run()
    const r = runTableIngester(db, activityIngester)
    expect(r).toMatchObject({ written: 1, skipped: 1 })
    expect(events('alpha').map(e => e.title)).toEqual(['old default'])
    expect(fs.existsSync(memoryFilePath('example-legacy'))).toBe(false)
  })

  it('appendScopedEvents refuses an event about a card in another workspace, and writes nothing', () => {
    const ev = { uid: 'hook:1', occurred_at: '2026-12-01T10:00:00Z', kind: 'card.audit' as const, actor_type: 'person' as const, actor: `user:${OWNER}`, raw_ref: 'hook:test', card_id: betaCard }
    expect(() => core.appendScopedEvents(db, 'alpha', [{ ...ev, uid: 'hook:0', card_id: alphaCard }, ev])).toThrow(core.WorkspaceWallError)
    expect(events('alpha')).toEqual([])
    expect(core.appendScopedEvents(db, 'alpha', [{ ...ev, card_id: alphaCard }])).toEqual({ written: 1, errors: 0 })
    expect(() => core.appendScopedEvents(db, 'alpha', [{ ...ev, uid: 'hook:2', card_id: 999_999_999 }])).toThrow(core.WorkspaceWallError)
  })

  it('a slug that tries to reach another file is refused', () => {
    for (const bad of ['../beta', 'beta.restricted', 'Beta', '', 'a/b']) {
      expect(() => core.appendScopedEvents(db, bad, [])).toThrow(core.WorkspaceWallError)
    }
    const ev = { uid: 'x:1', occurred_at: '2026-12-01T10:00:00Z', kind: 'card.status' as const, actor_type: 'system' as const, actor: 'board', raw_ref: 'x' }
    expect(core.writeRouted(db, 'test-source', [{ file: { kind: 'workspace', workspace: '../beta' }, event: ev }])).toEqual({ written: 0, errors: 1 })
  })

  it('a chat event can never land in a workspace file', () => {
    const ev = { uid: 'chat:1', occurred_at: '2026-12-01T10:00:00Z', kind: 'chat.user' as const, actor_type: 'person' as const, actor: `user:${OWNER}`, raw_ref: 'x' }
    expect(core.writeRouted(db, 'test-source', [{ file: core.wsFile('alpha'), event: ev }])).toEqual({ written: 0, errors: 1 })
    expect(db.prepare(`SELECT code FROM memory_ingest_errors WHERE uid = 'chat:1'`).get()).toEqual({ code: 'workspace_wall' })
  })

  it('a refused cross-workspace session command is recorded in the workspace the person named, never the target', () => {
    db.prepare(`INSERT INTO session_command_audit (user_id, auth_via, workspace, session_key, target_workspace, outcome, reason) VALUES (?, 'session', 'alpha', ?, 'beta', 'refused', 'cross_workspace')`)
      .run(OTHER, `card:${betaCard}`)
    runMemoryIngestOnce(db, { transcriptDir: null })
    const cmd = events('alpha').find(e => e.kind === 'session_command')!
    expect(cmd).toMatchObject({ actor: `user:${OTHER}`, card_id: null })
    expect(JSON.parse(cmd.meta)).toMatchObject({ outcome: 'refused', reason: 'cross_workspace' })
    expect(events('beta').some(e => e.kind === 'session_command')).toBe(false)
  })
})

describe('failures are visible and never break the user-facing action', () => {
  it('is off by default', () => {
    expect(memoryLogEnabled(db, {})).toBe(false)
    db.prepare(`INSERT INTO settings (key, value) VALUES ('memory_log_enabled', '1')`).run()
    expect(memoryLogEnabled(db, {})).toBe(true)
    expect(memoryLogEnabled(db, { CC_MEMORY_LOG_ENABLED: '0' })).toBe(false)
  })

  it('a storage failure keeps the cursor where it was, counts the failure, and the next tick catches up', () => {
    db.prepare(`UPDATE objectives SET status = 'working' WHERE id = ?`).run(alphaCard)
    const blocker = path.join(TMP, `not-a-dir-${run}`)
    fs.writeFileSync(blocker, 'a file where the memory folder should be')
    process.env.CC_MEMORY_DIR = blocker
    const failed = runTableIngester(db, objectiveEventsIngester)
    expect(failed.failed).toBe(true)
    const row = db.prepare(`SELECT cursor, consecutive_failures, errors, last_error FROM memory_ingest_cursors WHERE source = 'objective_events'`).get() as { cursor: string; consecutive_failures: number; errors: number; last_error: string }
    expect(row).toMatchObject({ cursor: '', consecutive_failures: 1, errors: 1 })
    expect(row.last_error).toBeTruthy()

    closeMemoryStore()
    process.env.CC_MEMORY_DIR = path.join(TMP, `memory-${run}-fixed`)
    const ok = runTableIngester(db, objectiveEventsIngester)
    expect(ok.failed).toBe(false)
    expect(ok.written).toBeGreaterThanOrEqual(2) // created ×2 cards + status
    expect(db.prepare(`SELECT consecutive_failures FROM memory_ingest_cursors WHERE source = 'objective_events'`).get()).toEqual({ consecutive_failures: 0 })
  })

  it('Clear chat keeps the messages in the log and adds chat.cleared', () => {
    db.prepare(`INSERT INTO settings (key, value) VALUES ('memory_log_enabled', '1')`).run()
    addMessage(OWNER, 'operation-kit-dev', { role: 'user', content: 'first question', provider: null, model: null, tool_name: null, meta: null })
    addMessage(OWNER, 'operation-kit-dev', { role: 'assistant', content: 'first answer', provider: null, model: null, tool_name: null, meta: null })
    expect(clearChat(OWNER, 'operation-kit-dev')).toBe(2)
    expect(db.prepare(`SELECT count(*) n FROM agent_chat_messages WHERE user_id = ?`).get(OWNER)).toEqual({ n: 0 })
    const chat = events({ kind: 'person', userId: OWNER })
    expect(chat.map(e => e.kind)).toEqual(['chat.user', 'chat.assistant', 'chat.cleared'])
    expect(chat[2]).toMatchObject({ actor: `user:${OWNER}`, actor_type: 'person', chat_lane: `${OWNER}:operation-kit-dev` })
    expect(JSON.parse(chat[2].meta).message_ids).toHaveLength(2)
    // The ingester running later writes nothing twice (same uids).
    runMemoryIngestOnce(db, { transcriptDir: null })
    expect(events({ kind: 'person', userId: OWNER })).toHaveLength(3)
  })

  it('Clear chat still clears when the log cannot be written, and the failure is counted', () => {
    db.prepare(`INSERT INTO settings (key, value) VALUES ('memory_log_enabled', '1')`).run()
    const blocker = path.join(TMP, `blocked-${run}`)
    fs.writeFileSync(blocker, 'x')
    process.env.CC_MEMORY_DIR = blocker
    addMessage(OWNER, 'operation-kit-dev', { role: 'user', content: 'hello', provider: null, model: null, tool_name: null, meta: null })
    expect(clearChat(OWNER, 'operation-kit-dev')).toBe(1)
    expect(db.prepare(`SELECT count(*) n FROM agent_chat_messages WHERE user_id = ?`).get(OWNER)).toEqual({ n: 0 })
    expect(db.prepare(`SELECT errors FROM memory_ingest_cursors WHERE source = 'chat-hooks'`).get()).toEqual({ errors: 1 })
  })

  it('an undone message is kept with a chat.undone event; nothing is written while the log is off', () => {
    const msg = addMessage(OWNER, 'operation-kit-dev', { role: 'user', content: 'take me back', provider: null, model: null, tool_name: null, meta: null })
    const input = { userId: OWNER, slug: 'operation-kit-dev', threadId: null, actor: 'system', reason: 'no AI seat could take the turn', rows: () => db.prepare('SELECT * FROM agent_chat_messages WHERE id = ?').all(msg.id) as Array<Record<string, unknown>> }
    expect(noteChatRemoval(db, 'undone', input)).toBe(0)
    db.prepare(`INSERT INTO settings (key, value) VALUES ('memory_log_enabled', '1')`).run()
    expect(noteChatRemoval(db, 'undone', input)).toBe(2)
    const chat = events({ kind: 'person', userId: OWNER })
    expect(chat.map(e => e.kind)).toEqual(['chat.user', 'chat.undone'])
    expect(chat[1]).toMatchObject({ actor: 'system', actor_type: 'system' })
    expect(JSON.parse(chat[1].meta).reason).toBe('no AI seat could take the turn')
  })
})

describe('rows logged once they finish', () => {
  it('waits until a finished row has settled (same-second finishes are never skipped)', () => {
    db.prepare(`DELETE FROM routine_runs`).run()
    const rid = Number(db.prepare(`INSERT INTO routines (name, cron_expr, objective_template) VALUES (?, '0 * * * *', ?)`).run(`memlog-${run}`, JSON.stringify({ workspace: 'alpha' })).lastInsertRowid)
    db.prepare(`INSERT INTO routine_runs (routine_id, kind, source, status, started_at, ended_at, output) VALUES (?, 'script', 'cron', 'succeeded', '2026-12-01 09:00:00', '2026-12-01 09:00:05', 'done')`).run(rid)
    db.prepare(`INSERT INTO routine_runs (routine_id, kind, source, status, started_at, ended_at) VALUES (?, 'script', 'cron', 'failed', datetime('now'), datetime('now'))`).run(rid)
    db.prepare(`INSERT INTO routine_runs (routine_id, kind, source, status, started_at) VALUES (?, 'script', 'cron', 'running', datetime('now'))`).run(rid)
    runMemoryIngestOnce(db, { transcriptDir: null })
    const runs = events('alpha').filter(e => e.kind === 'routine.run')
    expect(runs.map(e => JSON.parse(e.meta).status)).toEqual(['succeeded'])
    expect(runs[0]).toMatchObject({ actor: 'routine-scheduler', actor_type: 'system', body: 'done' })
  })
})

describe('transcripts', () => {
  it('leaves a partial last line for the next tick and counts lines that are not JSON', () => {
    const sid = `cc-${alphaCard}-1796300000001`
    const file = writeTranscript(sid, [{ type: 'warning', text: 'first', timestamp: '2026-12-01T10:00:00Z' }], 'not json at all\n{"type":"warning","text":"half')
    runMemoryIngestOnce(db, { transcriptDir })
    expect(events('alpha').filter(e => e.kind === 'session.warning').map(e => e.body)).toEqual(['first'])
    const cur = db.prepare(`SELECT cursor, skipped, last_skip_reason FROM memory_ingest_cursors WHERE source = ?`).get(`transcript:${sid}`) as { cursor: string; skipped: number; last_skip_reason: string }
    expect(cur).toMatchObject({ skipped: 1, last_skip_reason: 'unparseable_line' })
    fs.appendFileSync(file, ' line","timestamp":"2026-12-01T10:02:00Z"}\n')
    runMemoryIngestOnce(db, { transcriptDir })
    expect(events('alpha').filter(e => e.kind === 'session.warning').map(e => e.body)).toEqual(['first', 'half line'])
  })

  it('skips (and counts) a transcript that belongs to no card', () => {
    writeTranscript('chat-turn-123', [{ type: 'warning', text: 'x' }])
    const r = runMemoryIngestOnce(db, { transcriptDir })
    expect(r.transcripts).toMatchObject({ skipped: 1, written: 0 })
  })
})

describe('setting changes', () => {
  it('withholds the value of a credential-looking key and ignores a no-op', () => {
    const id = recordSettingChange(db, { key: 'example_api_token', oldValue: 'a', newValue: 'b', actor: `user:${OWNER}`, via: 'test' })
    expect(db.prepare('SELECT old_value, new_value FROM setting_changes WHERE id = ?').get(id)).toEqual({ old_value: '[withheld]', new_value: '[withheld]' })
    expect(recordSettingChange(db, { key: 'routines_enabled', oldValue: '1', newValue: '1', actor: 'x', via: 'test' })).toBeNull()
  })

  it('an install-wide change fans out to every live workspace file', () => {
    recordSettingChange(db, { key: 'agent_chat_demo', oldValue: '0', newValue: '1', actor: `user:${OWNER}`, actorUserId: OWNER, via: 'test' })
    runMemoryIngestOnce(db, { transcriptDir: null })
    for (const ws of ['alpha', 'beta']) {
      const ev = events(ws).find(e => e.kind === 'setting.changed')!
      expect(ev).toMatchObject({ actor: `user:${OWNER}`, actor_type: 'person' })
      expect(JSON.parse(ev.meta)).toMatchObject({ key: 'agent_chat_demo', install_wide: true, workspace: ws })
    }
  })
})

describe('actor classification', () => {
  it('maps the actor strings the board writes', () => {
    const ctx = { isUsername: (n: string) => n === 'owner' }
    expect(core.actorTypeOf('user:3', ctx)).toBe('person')
    expect(core.actorTypeOf('owner', ctx)).toBe('person')
    expect(core.actorTypeOf('bot:dev', ctx)).toBe('bot')
    expect(core.actorTypeOf('agent_key:7:Grok', ctx)).toBe('external')
    expect(core.actorTypeOf('cc-review-12-1', ctx)).toBe('reviewer')
    expect(core.actorTypeOf('cc-12-1796300000000', ctx)).toBe('worker')
    expect(core.actorTypeOf('state-poller', ctx)).toBe('system')
    expect(core.actorTypeOf(null, ctx)).toBe('system')
    expect(core.cardIdFromSessionId('cc-plan-55-9')).toBe(55)
    expect(core.cardIdFromSessionId('chat-1')).toBeNull()
  })
})
