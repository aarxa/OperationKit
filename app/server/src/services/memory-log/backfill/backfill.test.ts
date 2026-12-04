/**
 * obj 902189 — backfill existing history and vault notes into the event log
 * (docs/design/EVENT-LOG-MEMORY.md §5 "Backfill", §6 "Vault backfill", §13 step 4).
 *
 * Runs against a temp main DB, a temp memory folder and a temp COPY of the
 * synthetic vault in `src/__fixtures__/memory-backfill/vault` (made-up notes,
 * placeholder secrets). Nothing here reads or writes a live vault. Proves:
 *   1. DRY RUN reports what it would write (counts, a redacted sample) and
 *      writes nothing: no memory file is even created.
 *   2. APPLY writes the rows; a second apply writes zero; a third after one new
 *      line and one new meeting writes exactly those two.
 *   3. Imported rows carry provenance (path, line, date source, workspace), are
 *      REDACTED, and stay inside their workspace's file.
 *   4. The vault files are untouched by the import (byte-for-byte).
 *   5. The cite backfill (§13 step 4) is dry run first, then appends cites per
 *      bot without changing a word, keeps a rollback copy, and is idempotent.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-backfill-'))
process.env.DB_PATH = path.join(TMP, 'main.db')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.CC_SCRUB_DB_WRITES = '0'
delete process.env.CC_MEMORY_LOG_ENABLED
delete process.env.CC_MEMORY_CALL_INGEST_ENABLED

const { initDb, getDb } = await import('../../../db/index.js')
const { closeMemoryStore, memoryFilePath, withMemoryReader, appendEvents } = await import('../store.js')
const { registerKnownSecret, clearRegisteredSecretsForTests } = await import('../../secret-redaction.js')
const { logObjectiveAudit } = await import('../../objective-audit.js')
const { runBackfill, formatBackfillReport } = await import('./run.js')
const { citeBackfillFor, formatCiteBackfill } = await import('./cite-backfill.js')
const { lineKey } = await import('./vault-notes.js')
const { verifyNoteCites } = await import('../cite-verify.js')
const { parseCites } = await import('../../../../../shared/memory-cite.js')

type EvRow = { id: number; uid: string; kind: string; actor_type: string; actor: string | null; occurred_at: string; card_id: number | null; title: string; body: string; raw_ref: string | null; meta: string; redactions: number }

const FIXTURE = path.resolve(import.meta.dirname, '../../../__fixtures__/memory-backfill/vault')
const KB = path.join(TMP, 'kb')
const OK = 'operationkit'
const OTHER = 'other-ws'
const BOT = 'operation-kit-dev'
const BOT_DIR = path.join(KB, 'workspaces', OK, 'bots', BOT)
const SECRET = 'placeholder-not-a-real-value-q7z2'
const BEARER = 'placeholder-bearer-not-real-m4k8'
const NEON = 902150
const LOCK = 902160
const OTHER_CARD = 902300

let db: ReturnType<typeof getDb>

const setSetting = (key: string, v: string | null) => {
  if (v === null) db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, v)
}
const events = (ws: string): EvRow[] => withMemoryReader(ws, d => d.prepare('SELECT * FROM events ORDER BY id').all() as EvRow[], [] as EvRow[])
const calls = (ws: string) => withMemoryReader(ws, d => d.prepare('SELECT * FROM calls ORDER BY id').all() as Array<{ id: number; uid: string; source: string; title: string; started_at: string }>, [])
const segments = (ws: string) => withMemoryReader(ws, d => d.prepare('SELECT * FROM call_segments ORDER BY id').all() as Array<{ call_id: number; text: string }>, [])
const links = (ws: string) => withMemoryReader(ws, d => d.prepare(`SELECT call_id, card_id FROM call_links WHERE action = 'link' ORDER BY id`).all() as Array<{ call_id: number; card_id: number }>, [])

/** sha256 of every file under a folder, by relative path. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out[path.relative(root, p)] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    }
  }
  walk(root)
  return out
}

const total = (r: Awaited<ReturnType<typeof runBackfill>>, key: 'planned' | 'new' | 'written' | 'existing') => r.sources.reduce((n, s) => n + (s[key] ?? 0), 0)
const source = (r: Awaited<ReturnType<typeof runBackfill>>, name: string) => r.sources.find(s => s.source === name)!

let fixtureBefore: Record<string, string>

beforeAll(() => {
  fixtureBefore = snapshot(FIXTURE)
  fs.cpSync(FIXTURE, KB, { recursive: true })
  initDb()
  db = getDb()
  registerKnownSecret('EXAMPLE_FIXTURE_KEY', SECRET)
  for (const [slug, name] of [[OK, 'Operation Kit'], [OTHER, 'Other WS']]) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(slug, name)
  const card = (id: number, title: string, ws: string) =>
    db.prepare(`INSERT INTO objectives (id, title, workspace, project, status) VALUES (?, ?, ?, 'demo', 'queue')`).run(id, title, ws)
  card(NEON, 'Neon stays off until a person turns it on', OK)
  card(LOCK, 'Fix the deploy lock', OK)
  card(OTHER_CARD, 'Other workspace only work', OTHER)
  // History in the main DB: status changes (trigger → objective_events) and their audit rows.
  for (const [id, ws] of [[NEON, OK], [LOCK, OK], [OTHER_CARD, OTHER]] as const) {
    db.prepare(`UPDATE objectives SET status = 'working' WHERE id = ?`).run(id)
    logObjectiveAudit(db, { objectiveId: id, eventType: 'status_change', fromStatus: 'queue', toStatus: 'working', actor: 'user:1', pathway: 'test', workspace: ws, reason: 'started' })
  }
})

afterAll(() => {
  closeMemoryStore()
  clearRegisteredSecretsForTests()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('memory-log backfill (obj 902189)', () => {
  let vaultBefore: Record<string, string>

  it('dry run reports the events it would write and writes nothing', async () => {
    vaultBefore = snapshot(KB)
    const r = await runBackfill({ workspace: OK, kbRoot: KB, db })
    expect(r.refused).toBeUndefined()
    expect(r.mode).toBe('dry_run')

    const notes = source(r, 'notes')
    // journal 4 (server line skipped) + archive 1 (one roll-over copy deduped) + profile 3 + open-loops 1 (derived line skipped) + 1 decision page
    expect(notes.planned).toBe(10)
    expect(notes.new).toBe(10)
    expect(notes.skipped).toMatchObject({ server_journal_line: 1, duplicate_entry: 1, derived_open_loops_line: 1, generated_decision_log: 1 })
    expect(source(r, 'meetings').planned).toBe(2)
    const history = r.sources.filter(s => s.source.startsWith('history:'))
    expect(history.reduce((n, s) => n + s.new, 0)).toBeGreaterThan(0)
    expect(history.reduce((n, s) => n + (s.skipped.other_workspace_event ?? 0), 0)).toBeGreaterThan(0)

    // The sample is redacted: a dry run never prints a secret from a note.
    const printed = formatBackfillReport(r) + JSON.stringify(r)
    expect(printed).not.toContain(SECRET)
    expect(printed).not.toContain(BEARER)
    expect(printed).toContain('DRY RUN')

    // Nothing written: no memory file exists for either workspace, the vault is unchanged.
    expect(fs.existsSync(memoryFilePath(OK))).toBe(false)
    expect(fs.existsSync(memoryFilePath(OTHER))).toBe(false)
    expect(r.sources.every(s => s.written === undefined)).toBe(true)
    expect(snapshot(KB)).toEqual(vaultBefore)
  })

  it('apply is refused while the event log is off, and writes nothing', async () => {
    const r = await runBackfill({ workspace: OK, kbRoot: KB, db, apply: true })
    expect(r.refused).toMatch(/memory_log_enabled/)
    expect(fs.existsSync(memoryFilePath(OK))).toBe(false)
  })

  it('refuses an unknown workspace', async () => {
    expect((await runBackfill({ workspace: 'nope', kbRoot: KB, db })).refused).toMatch(/workspace/)
    expect((await runBackfill({ workspace: '../etc', kbRoot: KB, db })).refused).toMatch(/workspace/)
  })

  it('cite backfill apply is refused on a workspace whose log is still empty', () => {
    const r = citeBackfillFor({ bot: BOT, workspace: OK, kbRoot: KB, apply: true })
    expect(r.ok).toBe(false)
    expect(snapshot(KB)).toEqual(vaultBefore)
  })

  it('apply writes the rows: provenance, redaction, workspace scope; the vault is untouched', async () => {
    setSetting('memory_log_enabled', '1')
    setSetting('memory_call_ingest_enabled', '1')
    const dry = await runBackfill({ workspace: OK, kbRoot: KB, db })
    const r = await runBackfill({ workspace: OK, kbRoot: KB, db, apply: true })
    expect(r.refused).toBeUndefined()
    expect(total(r, 'written')).toBe(total(dry, 'new'))
    expect(r.sources.every(s => (s.errors ?? 0) === 0)).toBe(true)
    expect(source(r, 'notes').written).toBe(10)
    expect(source(r, 'meetings').written).toBe(2)

    const rows = events(OK)
    const notes = rows.filter(e => e.kind.startsWith('note.'))
    expect(notes).toHaveLength(10)
    expect(new Set(notes.map(e => e.kind))).toEqual(new Set(['note.journal', 'note.profile', 'note.open_loop', 'note.decision_doc']))
    for (const e of notes) {
      const meta = JSON.parse(e.meta)
      expect(e.raw_ref).toMatch(/^vault:workspaces\/operationkit\//)
      expect(meta.workspace).toBe(OK)
      expect(meta.path).toMatch(/^workspaces\/operationkit\//)
      expect(meta.imported_by).toBe('vault-backfill')
      expect(['line', 'heading', 'mtime', 'front_matter', 'file_name']).toContain(meta.dated_by)
      expect(meta.card_refs).not.toContain(OTHER_CARD) // another workspace's card is never linked
      expect(e.card_id).toBeNull()
    }
    // Dates come from the line, else the heading above it.
    const pr = notes.find(e => e.title.includes('PR 988'))!
    expect(pr.occurred_at).toBe('2026-12-02T16:40:00.000Z')
    expect(JSON.parse(pr.meta)).toMatchObject({ dated_by: 'line', line: 4, card_refs: [NEON], bot: BOT })
    expect(pr.actor).toBe(`bot:${BOT}`)
    const heading = notes.find(e => e.title.startsWith('Deploy only after'))!
    expect(heading.occurred_at).toBe('2026-11-25T00:00:00.000Z')
    expect(JSON.parse(heading.meta).dated_by).toBe('heading')
    const doc = notes.find(e => e.kind === 'note.decision_doc')!
    expect(doc.title).toBe('One memory file per workspace')
    expect(doc.occurred_at).toBe('2026-11-30T00:00:00.000Z')
    expect(doc.actor).toBe(`card:${LOCK}`)

    // Redacted at write time: the placeholder secret and the bearer value are gone, and counted.
    const stored = JSON.stringify(rows) + JSON.stringify(segments(OK)) + JSON.stringify(calls(OK))
    expect(stored).not.toContain(SECRET)
    expect(stored).not.toContain(BEARER)
    expect(stored).not.toContain('dana.personal@')
    expect(notes.filter(e => e.redactions > 0).length).toBeGreaterThanOrEqual(2)

    // Meetings became calls in the same workspace, linked only to this workspace's cards.
    const cs = calls(OK)
    expect(cs.map(c => c.uid).sort()).toEqual(['granola:not_fixture_ops_sync', expect.stringMatching(/^other:vault-meeting:[0-9a-f]{32}$/)])
    const ops = cs.find(c => c.uid === 'granola:not_fixture_ops_sync')!
    expect(ops.started_at).toBe('2026-12-02T00:00:00.000Z')
    expect(links(OK)).toContainEqual({ call_id: ops.id, card_id: LOCK })
    const header = rows.find(e => e.kind === 'call.recorded' && e.title === 'Weekly ops sync')!
    expect(JSON.parse(header.meta)).toMatchObject({ truncated_source: true, vault_path: 'workspaces/operationkit/meetings/2026-12-02-weekly-ops-sync.md', transcript_from: 'vault_transcript' })

    // History rows for this workspace only.
    expect(rows.some(e => e.card_id === NEON && e.kind === 'card.status')).toBe(true)
    expect(rows.some(e => e.card_id === OTHER_CARD)).toBe(false)
    expect(stored).not.toContain('Other-workspace-only entry')
    expect(fs.existsSync(memoryFilePath(OTHER))).toBe(false)

    // The original notes are where they were, byte for byte.
    expect(snapshot(KB)).toEqual(vaultBefore)
  })

  it('a second apply writes zero rows', async () => {
    const before = events(OK).length
    const r = await runBackfill({ workspace: OK, kbRoot: KB, db, apply: true })
    expect(total(r, 'written')).toBe(0)
    expect(total(r, 'new')).toBe(0)
    expect(total(r, 'existing')).toBe(total(r, 'planned'))
    expect(events(OK).length).toBe(before)
    expect(calls(OK)).toHaveLength(2)
  })

  it('a later apply adds only what is truly new (one new line, one new meeting)', async () => {
    const before = events(OK).length
    fs.appendFileSync(path.join(BOT_DIR, 'profile.md'), '- 2026-12-04: Always run the dry run first.\n')
    fs.writeFileSync(path.join(KB, 'workspaces', OK, 'meetings', '2026-12-04-new-call.md'),
      '---\nworkspace: operationkit\ndate: 2026-12-04\n---\n\n# New call\n\n## Transcript\n\nA short new call.\n')
    const r = await runBackfill({ workspace: OK, kbRoot: KB, db, apply: true, sources: ['notes', 'meetings'] })
    expect(source(r, 'notes').written).toBe(1)
    expect(source(r, 'meetings').written).toBe(1)
    expect(events(OK).length).toBe(before + 2) // the note + the new call's header event
    expect(calls(OK)).toHaveLength(3)
  })

  it('another workspace is backfilled into its own file only', async () => {
    const okCount = events(OK).length
    const r = await runBackfill({ workspace: OTHER, kbRoot: KB, db, apply: true })
    expect(source(r, 'notes').written).toBe(1)
    expect(source(r, 'meetings').written).toBe(1)
    const other = events(OTHER)
    expect(other.some(e => e.card_id === OTHER_CARD)).toBe(true)
    expect(other.every(e => e.card_id === null || e.card_id === OTHER_CARD)).toBe(true)
    expect(JSON.stringify(other)).not.toContain('Neon')
    expect(events(OK).length).toBe(okCount)
  })

  it('cite backfill: dry run proposes, apply appends cites with a rollback copy, a second apply changes nothing', () => {
    // A PR event the journal line "Merged PR 988" should be matched to.
    const [prEv] = appendEvents(OK, [{
      uid: 'fixture:pr-988-merged', occurred_at: '2026-12-02T16:35:00.000Z', kind: 'card.pr', actor_type: 'system', actor: 'github',
      card_id: NEON, title: 'PR 988 merged', raw_ref: 'table:objective_prs#1', meta: { from: 'open', to: 'merged', pr_number: 988 },
    }])
    const files = ['journal.md', 'profile.md', 'open-loops.md'].map(f => path.join(BOT_DIR, f))
    const original = Object.fromEntries(files.map(f => [f, fs.readFileSync(f, 'utf8')]))

    const dry = citeBackfillFor({ bot: BOT, workspace: OK, kbRoot: KB })
    if (!dry.ok) throw new Error(dry.reason)
    expect(dry.dryRun).toBe(true)
    for (const f of files) expect(fs.readFileSync(f, 'utf8')).toBe(original[f])
    const journal = dry.files.find(f => f.rel.endsWith('/journal.md'))!
    expect(journal.already_cited).toBe(1) // the server line
    const prLine = journal.proposals.find(p => p.text.includes('PR 988'))!
    expect(prLine.matched).toBe('event')
    expect(prLine.cite).toBe(`[src: card #${NEON} · ev ${prEv.id} · 2026-12-02 16:35Z]`)
    expect(journal.proposals.find(p => p.text.includes('#902300'))!.cite).toBe('[src: none]') // another workspace's card
    const loops = dry.files.find(f => f.rel.endsWith('/open-loops.md'))!
    expect(loops.proposals).toHaveLength(1) // the derived block is left alone
    expect(loops.proposals[0].cite).toMatch(new RegExp(`^\\[src: card #${LOCK} · ev \\d+`))
    expect(formatCiteBackfill(dry)).not.toContain(SECRET)

    const applied = citeBackfillFor({ bot: BOT, workspace: OK, kbRoot: KB, apply: true, now: new Date('2026-12-04T12:00:00Z') })
    if (!applied.ok) throw new Error(applied.reason)
    for (const f of files) {
      const res = applied.files.find(x => f.endsWith(x.rel))!
      // Rollback copy = the untouched original.
      expect(fs.readFileSync(path.join(KB, res.backup!), 'utf8')).toBe(original[f])
      const before = original[f].split('\n')
      const after = fs.readFileSync(f, 'utf8').split('\n')
      expect(after).toHaveLength(before.length)
      // No word deleted or rewritten: every line still starts with what it said.
      before.forEach((line, i) => expect(after[i].startsWith(line.trimEnd())).toBe(true))
      for (const p of res.proposals) expect(after[p.line - 1].endsWith(p.cite)).toBe(true)
    }
    // The new cite resolves back to the PR event in this workspace's log.
    const journalText = fs.readFileSync(files[0], 'utf8')
    const check = verifyNoteCites(OK, journalText)
    const prCheck = check.lines.find(l => l.text.includes('PR 988'))!
    expect(prCheck.resolved.some(r => r.status === 'found' && r.sources.some(s => s.id === prEv.id))).toBe(true)
    expect(parseCites(journalText).length).toBe(journalText.split('\n').filter(l => l.startsWith('- ')).length)

    // A second apply finds every line cited and writes nothing (no new rollback copy either).
    const listing = fs.readdirSync(BOT_DIR).sort()
    const again = citeBackfillFor({ bot: BOT, workspace: OK, kbRoot: KB, apply: true, now: new Date('2026-12-04T13:00:00Z') })
    if (!again.ok) throw new Error(again.reason)
    expect(again.files.every(f => f.proposals.length === 0 && !f.changed)).toBe(true)
    expect(fs.readdirSync(BOT_DIR).sort()).toEqual(listing)
  })

  it('a cite added to a note line does not make the line new again (uid ignores cites)', async () => {
    expect(lineKey('- 2026-12-02 16:40: Merged PR 988. [src: card #902150 · ev 9 · 2026-12-02 16:35Z]')).toBe(lineKey('- 2026-12-02 16:40: Merged PR 988.'))
    const r = await runBackfill({ workspace: OK, kbRoot: KB, db, sources: ['notes'] })
    expect(source(r, 'notes').new).toBe(0)
  })

  it('cite backfill refuses a bad slug and a bot folder that is a symlink', () => {
    expect(citeBackfillFor({ bot: '../x', workspace: OK, kbRoot: KB }).ok).toBe(false)
    const link = path.join(KB, 'workspaces', OK, 'bots', 'linked-bot')
    fs.symlinkSync(path.join(KB, 'workspaces', OTHER, 'bots', BOT), link)
    const r = citeBackfillFor({ bot: 'linked-bot', workspace: OK, kbRoot: KB, apply: true })
    expect(r.ok).toBe(false)
    fs.unlinkSync(link)
  })

  it('a note that is a symlink (here: into another workspace) is skipped, never read', async () => {
    const dir = path.join(KB, 'workspaces', OK, 'bots', 'sneaky-bot')
    fs.mkdirSync(dir)
    fs.symlinkSync(path.join(KB, 'workspaces', OTHER, 'bots', BOT, 'journal.md'), path.join(dir, 'journal.md'))
    const r = await runBackfill({ workspace: OK, kbRoot: KB, db, sources: ['notes'] })
    expect(source(r, 'notes').skipped.file_symlink).toBe(1)
    expect(JSON.stringify(r)).not.toContain('Other-workspace-only')
    fs.rmSync(dir, { recursive: true })
  })

  it('never writes into the committed fixture', () => {
    expect(snapshot(FIXTURE)).toEqual(fixtureBefore)
  })
})
