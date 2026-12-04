/**
 * obj 902187 — vault notes as cited, derived views over the event log
 * (docs/design/EVENT-LOG-MEMORY.md §10).
 *
 * Real main DB (temp file), a temp memory folder (CC_MEMORY_DIR) and a temp
 * knowledge base: nothing here touches a live vault. Proves:
 *   1. CITE FORMAT: the one parser and formatter round-trip every ref kind.
 *   2. GENERATED WITH CITES: every derived open-loops line and journal line ends
 *      with a cite, and every cite resolves back to the event it came from.
 *   3. NO INVENTED FACTS: a line only says what the card's events say (no PR
 *      without a card.pr row; a card with no rows gets no status at all).
 *   4. REGENERATE: new events update stale lines, closed cards leave the list,
 *      finished work lands in the journal, and the same log gives the same bytes.
 *   5. CHECK: verifyNoteCites marks ok / newer / missing / uncited / unchecked,
 *      and only inside the workspace it is checked against.
 *   6. WRITES: off by default, only inside the bot's own folder in the right
 *      workspace, never through a symlink, and nothing a person or bot wrote
 *      outside the derived block is lost.
 *   7. PROMPT MARKS: behind memory_cite_marks, the prompt copy carries the marks
 *      and the rules; the file does not, and a save strips them.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-derived-notes-'))
const TMP_DB = path.join(TMP, 'main.db')
const KB = path.join(TMP, 'kb')
const MEM = path.join(TMP, 'memory')
process.env.DB_PATH = TMP_DB
process.env.CC_MEMORY_DIR = MEM
process.env.JWT_SECRET = 'test-secret-derived-notes-xxxxxxx'
process.env.AGENT_CHAT_PROVIDER = 'demo'

const { initDb, getDb } = await import('../../db/index.js')
const { createWorkspace } = await import('../workspaces.js')
const { grantBotWorkspace } = await import('../agent-chat/bot-workspaces.js')
const { parseAgentText, BUILTIN_DIR } = await import('../agent-chat/agent-defs.js')
const { withResolvedKnowledgeFolders } = await import('../agent-chat/knowledge-folders.js')
const { kbWorkspacesForChat } = await import('../agent-chat/tools.js')
const { botMemoryPromptBlock, findBotMemoryDir, parseJournal } = await import('../agent-chat/bot-memory.js')
const { openLoopsPromptBlock, waitingOnOwner } = await import('../agent-chat/open-loops.js')
const { appendEvents, closeMemoryStore } = await import('./store.js')
const { contentForKbWrite } = await import('./bot-memory-redact.js')
const { formatCite, parseCites, renderCiteMark, stripCiteMarks } = await import('../../../../shared/memory-cite.js')
const { annotateNote, resolveCiteRef, verifyNoteCites } = await import('./cite-verify.js')
const {
  BOT_NOTES_HEADING, CITE_MARKS_SETTING, DERIVED_CLOSE, DERIVED_NOTES_SETTING, KEPT_HEADING,
  citedEventIds, deriveJournalLines, deriveOpenLoops, mergeJournal, renderOpenLoopsFile,
} = await import('./derived-notes.js')
const { rebuildBotNotesFor } = await import('./rebuild-notes.js')
const { runMemoryIngestOnce } = await import('./ingest/tick.js')
type Agent = import('../agent-chat/agent-defs.js').ChatAgent
type MemoryEventInput = import('../../../../shared/memory-log.js').MemoryEventInput

const OK = 'operationkit'
const EXAMPLE = 'your-org'
const DEV = 'operation-kit-dev'
const ADMIN = 1
const DIR = `workspaces/${OK}/bots/${DEV}`
const L_REL = `${DIR}/open-loops.md`
const J_REL = `${DIR}/journal.md`
const P_REL = `${DIR}/profile.md`
const abs = (rel: string) => path.join(KB, rel)
const BOTS = [{ slug: DEV, name: 'Operation Kit Dev' }]
const NOW = new Date('2026-12-04T12:00:00Z')

// Cards the bot owns.
const NEON = 902150 // review → done, PR 988 merged
const LOCK = 902160 // working, decision 41 raised → decided
const AIREV = 902170 // in AI review
const NOLOG = 902199 // owned, no events at all
const OLD = 902100 // finished before the window
const OTHER = 902300 // another workspace's card

/** Event ids by name, as the store gave them. */
const ID: Record<string, number> = {}
let seq = 0
function add(ws: string, name: string, e: Omit<MemoryEventInput, 'uid' | 'actor_type'> & { actor_type?: MemoryEventInput['actor_type'] }): number {
  const [r] = appendEvents(ws, [{ uid: `fixture:${ws}:${name}:${++seq}`, actor_type: 'system', ...e } as MemoryEventInput])
  ID[name] = r.id
  return r.id
}
const status = (ws: string, name: string, card: number, at: string, from: string | null, to: string) =>
  add(ws, name, { occurred_at: at, kind: from ? 'card.status' : 'card.created', card_id: card, title: `Card #${card} ${from ?? 'created'} → ${to}`, meta: from ? { from, to } : { to } })

/** Phase 1: the log as of 2026-12-03. */
function seedPhase1(): void {
  status(OK, 'old.created', OLD, '2026-11-28T09:00:00Z', null, 'queue')
  status(OK, 'old.done', OLD, '2026-11-30T09:00:00Z', 'working', 'done')

  status(OK, 'neon.created', NEON, '2026-12-01T09:00:00Z', null, 'queue')
  add(OK, 'neon.audit', { occurred_at: '2026-12-01T09:00:01Z', kind: 'card.audit', card_id: NEON, title: 'audit', meta: { title_snapshot: 'Neon stays off until a person turns it on' } })
  status(OK, 'neon.working', NEON, '2026-12-01T10:00:00Z', 'queue', 'working')
  add(OK, 'neon.pr', { occurred_at: '2026-12-02T11:00:00Z', kind: 'card.pr', card_id: NEON, title: 'PR linked', meta: { to: 'open', pr_number: 988 } })
  status(OK, 'neon.review', NEON, '2026-12-02T12:00:00Z', 'working', 'review')
  add(OK, 'neon.verdict', { occurred_at: '2026-12-02T12:30:00Z', kind: 'card.verdict', card_id: NEON, title: 'verdict', meta: { to: 'pass' } })

  status(OK, 'lock.created', LOCK, '2026-12-01T08:00:00Z', null, 'queue')
  status(OK, 'lock.working', LOCK, '2026-12-01T08:30:00Z', 'queue', 'working')
  add(OK, 'lock.decision', { occurred_at: '2026-12-03T09:40:00Z', kind: 'decision.raised', card_id: LOCK, decision_id: 41, title: 'Merge PR 990 now or wait for the freeze?' })

  status(OK, 'airev.created', AIREV, '2026-12-03T07:00:00Z', null, 'queue')
  status(OK, 'airev.working', AIREV, '2026-12-03T07:10:00Z', 'queue', 'working')
  status(OK, 'airev.ai', AIREV, '2026-12-03T10:00:00Z', 'working', 'ai_review')

  status(EXAMPLE, 'other.created', OTHER, '2026-12-01T08:00:00Z', null, 'queue')
}

/** Phase 2: what happened on 2026-12-04. */
function seedPhase2(): void {
  add(OK, 'neon.merged', { occurred_at: '2026-12-04T08:00:00Z', kind: 'card.pr', card_id: NEON, title: 'PR merged', meta: { from: 'open', to: 'merged', pr_number: 988 } })
  status(OK, 'neon.done', NEON, '2026-12-04T08:05:00Z', 'review', 'done')
  add(OK, 'lock.decided', { occurred_at: '2026-12-04T09:00:00Z', kind: 'decision.decided', card_id: LOCK, decision_id: 41, title: 'Merge PR 990 now or wait for the freeze?', meta: { choice: 'A' } })
}

const OWNED = [NEON, LOCK, AIREV, NOLOG, OLD]

function dev(): Agent {
  const file = path.join(BUILTIN_DIR, DEV, 'agent.md')
  const parsed = parseAgentText(fs.readFileSync(file, 'utf8'), file, DEV, 'builtin')
  if (!parsed.agent) throw new Error(parsed.errors.join('; '))
  return { ...parsed.agent, knowledge_folders: [`workspaces/${OK}`, `workspaces/${EXAMPLE}`] }
}
const ctx = () => ({ agent: withResolvedKnowledgeFolders(dev(), KB, kbWorkspacesForChat(ADMIN, DEV)), kbRoot: KB, userId: ADMIN, workspace: OK, username: 'Operator' })
const setSetting = (key: string, v: string | null) => {
  const db = getDb()
  if (v === null) db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, v)
}
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
  fs.writeFileSync(abs(rel), text)
}
const read = (rel: string) => fs.readFileSync(abs(rel), 'utf8')
/** Every file under a folder, relative, sorted. */
function tree(root: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out.push(path.relative(root, p))
    }
  }
  if (fs.existsSync(root)) walk(root)
  return out.sort()
}
const derive = () => deriveOpenLoops({ workspace: OK, cardIds: OWNED, owner: 'Operator', botName: 'Operation Kit Dev', titles: { [LOCK]: 'Fix the deploy lock' }, now: NOW })

function resetLog(): void {
  closeMemoryStore()
  fs.rmSync(MEM, { recursive: true, force: true })
  for (const k of Object.keys(ID)) delete ID[k]
}

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')").run(ADMIN)
  createWorkspace({ slug: OK, name: 'Operation Kit' })
  createWorkspace({ slug: EXAMPLE, name: 'Example Growth' })
  for (const ws of [OK, EXAMPLE]) grantBotWorkspace(DEV, ws, 'operator')
  const card = db.prepare('INSERT INTO objectives (id, title, workspace, status, agent_context) VALUES (?, ?, ?, ?, ?)')
  card.run(NEON, 'Neon card (board title)', OK, 'working', DEV)
  card.run(LOCK, 'Fix the deploy lock', OK, 'working', DEV)
  card.run(AIREV, 'Tidy the reviewer prompt', OK, 'working', DEV)
  card.run(NOLOG, 'Card with no log rows', OK, 'working', DEV)
  card.run(OLD, 'Old finished card', OK, 'done', DEV)
  card.run(902400, 'Someone else\'s card', OK, 'working', 'general')
})

afterAll(() => {
  closeMemoryStore()
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  resetLog()
  seedPhase1()
  fs.rmSync(KB, { recursive: true, force: true })
  for (const ws of [OK, EXAMPLE]) fs.mkdirSync(path.join(KB, 'workspaces', ws), { recursive: true })
  for (const k of [DERIVED_NOTES_SETTING, CITE_MARKS_SETTING, 'bot_memory_bots', 'open_loops_bots']) setSetting(k, null)
})

describe('1. the cite format', () => {
  it('formats and parses every ref kind, round-trip', () => {
    const cite = formatCite([
      { kind: 'card', id: 902150 }, { kind: 'event', file: 'workspace', id: 88123 }, { kind: 'event', file: 'restricted', id: 7 },
      { kind: 'event', file: 'person', id: 9 }, { kind: 'session', id: 'cc-902150-1733300000000' },
      { kind: 'call', file: 'restricted', id: 42, offset_ms: 3_723_000 }, { kind: 'decision', id: 41 }, { kind: 'pr', number: 988 },
    ], '2026-12-03T14:02:41Z')
    expect(cite).toBe('[src: card #902150 · ev 88123 · ev r7 · ev p9 · session cc-902150-1733300000000 · call r42@01:02:03 · decision 41 · pr 988 · 2026-12-03 14:02Z]')
    const [p] = parseCites(`- 2026-12-03 14:02Z: Neon stays off. ${cite}`)
    expect(p.errors).toEqual([])
    expect(p.time).toBe('2026-12-03T14:02:00.000Z')
    expect(formatCite(p.refs, p.time)).toBe(cite)
  })

  it('reads [src: none], reports parts it cannot read, and finds several cites on a line', () => {
    const cites = parseCites('a [src: none] b [src: card #1 · banana · 2026-12-03 14:02Z] c [src: ev 0]')
    expect(cites.map(c => c.none)).toEqual([true, false, false])
    expect(cites[1].errors).toEqual(['banana'])
    expect(cites[1].refs).toEqual([{ kind: 'card', id: 1 }])
    expect(cites[2].errors).toEqual(['ev 0'])
    expect(formatCite([])).toBe('[src: none]')
  })

  it('marks are prompt decoration: rendered, then stripped back to the original text', () => {
    const line = '- 2026-12-02: PR 988 is open. [src: card #902150 · 2026-12-02 11:00Z]'
    const marked = `${line} ${renderCiteMark('newer', 'card #902150 is done since 2026-12-04')}`
    expect(marked).toContain('⟨newer: card #902150 is done since 2026-12-04⟩')
    expect(stripCiteMarks(`${marked}\n- x ⟨uncited⟩`)).toBe(`${line}\n- x`)
    expect(renderCiteMark('ok')).toBe('')
  })
})

describe('2-3. open loops generated from the log, every line cited, nothing invented', () => {
  it('builds one cited line per open owned card, by who it waits on', () => {
    const d = derive()
    // owner first; inside a section the loop waiting longest (oldest newest-event) first
    expect(d.loops.map(l => [l.card, l.waitingOn])).toEqual([[NEON, 'owner'], [LOCK, 'owner'], [AIREV, 'review']])
    expect(d.absent).toEqual([NOLOG])
    const neon = d.loops.find(l => l.card === NEON)!.line
    // title from the log (audit snapshot), not the board's label
    expect(neon).toBe(`**Neon stays off until a person turns it on** (#${NEON}, opened 2026-12-01). In review (AI review: pass); PR 988 open. Waiting on: Operator. [src: card #${NEON} · ev ${ID['neon.verdict']} · 2026-12-02 12:30Z]`)
    const lock = d.loops.find(l => l.card === LOCK)!.line
    expect(lock).toContain('Decision 41 open since 2026-12-03: Merge PR 990 now or wait for the freeze?')
    expect(lock).toContain(`[src: card #${LOCK} · decision 41 · ev ${ID['lock.decision']} · 2026-12-03 09:40Z]`)
    // the closed card is not a loop, and the owner section comes first (the digest reads it)
    expect(d.block).not.toContain(`#${OLD}`)
    const w = waitingOnOwner(d.block)!
    expect(w.heading).toBe('Waiting on Operator')
    expect(w.items).toHaveLength(2)
  })

  it('says nothing the log does not hold', () => {
    const d = derive()
    const airev = d.loops.find(l => l.card === AIREV)!.line
    expect(airev).not.toMatch(/PR|Decision|secret|Blocker|STALE/)
    expect(airev).toContain('In AI review')
    // no title in the log and none passed as a label → "Card #N"
    expect(airev).toContain(`**Card #${AIREV}** (#${AIREV}, opened 2026-12-03)`)
    // a card with no rows is named, with an explicit "no source", and no status is claimed
    const noLog = d.block.split('\n').find(l => l.includes(`#${NOLOG}`))!
    expect(noLog).toContain('[src: none]')
    expect(noLog).not.toMatch(/review|working|queue/i)
  })

  it('every derived line resolves back to the event it was built from', () => {
    const file = renderOpenLoopsFile(null, derive().block, 'Operation Kit Dev')
    const v = verifyNoteCites(OK, file)
    const loopLines = v.lines.filter(l => /^\d+\./.test(l.text))
    expect(loopLines).toHaveLength(3)
    for (const l of loopLines) {
      expect(l.mark).toBe('ok')
      const ev = l.resolved.find(r => r.ref.kind === 'event')!
      expect(ev.status).toBe('found')
      const card = Number(/#(\d+),/.exec(l.text)![1])
      expect(ev.sources[0].card_id).toBe(card)
      // the cited event is the card's newest one
      const direct = resolveCiteRef(OK, { kind: 'card', id: card })
      expect(direct.sources[0].id).toBe(ev.sources[0].id)
    }
    expect(v.lines.find(l => l.text.includes(`#${NOLOG}`))!.mark).toBe('uncited')
    // a single ref resolves to its row with its kind and meta
    const r = resolveCiteRef(OK, { kind: 'event', file: 'workspace', id: ID['neon.pr'] })
    expect(r).toMatchObject({ status: 'found', sources: [{ kind: 'card.pr', card_id: NEON, meta: { pr_number: 988 } }] })
    expect(resolveCiteRef(OK, { kind: 'pr', number: 988 }).sources[0].id).toBe(ID['neon.pr'])
    expect(resolveCiteRef(OK, { kind: 'decision', id: 41 }).sources[0].id).toBe(ID['lock.decision'])
  })

  it('journal lines: one cited line per finished card, merged PR and decided decision', () => {
    seedPhase2()
    const lines = deriveJournalLines(OK, OWNED)
    expect(lines.map(l => l.line)).toEqual([
      `- 2026-12-04 09:00Z: decision 41 on #${LOCK} decided: A (Merge PR 990 now or wait for the freeze?). [src: card #${LOCK} · decision 41 · ev ${ID['lock.decided']} · 2026-12-04 09:00Z]`,
      `- 2026-12-04 08:05Z: #${NEON} Neon stays off until a person turns it on done. [src: card #${NEON} · ev ${ID['neon.done']} · 2026-12-04 08:05Z]`,
      `- 2026-12-04 08:00Z: PR 988 merged for #${NEON} Neon stays off until a person turns it on. [src: card #${NEON} · ev ${ID['neon.merged']} · 2026-12-04 08:00Z]`,
      `- 2026-11-30 09:00Z: #${OLD} done. [src: card #${OLD} · ev ${ID['old.done']} · 2026-11-30 09:00Z]`,
    ])
    // the journal parser reads them as dated entries
    expect(parseJournal(lines.map(l => l.line).join('\n')).entries.map(e => e.date)).toEqual(['2026-12-04', '2026-12-04', '2026-12-04', '2026-11-30'])
  })
})

describe('2b. end to end with the real ingester (obj 902181)', () => {
  it('a card moved on the board is ingested, derived into a cited loop, and its cite resolves', () => {
    resetLog()
    const db = getDb()
    const CARD = 902500
    db.prepare('INSERT INTO objectives (id, title, workspace, status, agent_context) VALUES (?, ?, ?, ?, ?)').run(CARD, 'Board-made card', OK, 'queue', DEV)
    db.prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(CARD)
    db.prepare("INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, 'acme/app', 77, 'https://github.com/acme/app/pull/77', 'open')").run(CARD)
    db.prepare("UPDATE objectives SET status = 'review' WHERE id = ?").run(CARD)
    runMemoryIngestOnce(db, { transcriptDir: null })
    const d = deriveOpenLoops({ workspace: OK, cardIds: [CARD], owner: 'Operator', botName: 'Dev', titles: { [CARD]: 'Board-made card' }, now: new Date() })
    expect(d.loops).toHaveLength(1)
    expect(d.loops[0].line).toMatch(/In review; PR 77 open\. Waiting on: Operator\. \[src: card #902500 · ev \d+ · \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z\]$/)
    const v = verifyNoteCites(OK, d.block)
    expect(v.lines.map(l => l.mark)).toEqual(['ok'])
    const ev = v.lines[0].resolved.find(r => r.ref.kind === 'event')!
    expect(ev.sources[0]).toMatchObject({ card_id: CARD })
    expect(['card.status', 'card.pr']).toContain(ev.sources[0].kind)
    db.prepare('DELETE FROM objectives WHERE id = ?').run(CARD) // keep the owned-card set of the other tests
  })
})

describe('4-5. regenerating and checking against a log that moved on', () => {
  it('a line written before the log moved is marked newer, with what changed', () => {
    const stale = [
      `- 2026-12-02 12:30Z: Neon PR 988 is in review. [src: card #${NEON} · ev ${ID['neon.verdict']} · 2026-12-02 12:30Z]`,
      `- 2026-12-03 09:40Z: Decision 41 is waiting on Operator. [src: decision 41 · 2026-12-03 09:40Z]`,
      '- Neon will switch itself back on.',
      `- The other workspace's card. [src: card #${OTHER} · 2026-12-01 08:00Z]`,
      `- A typo'd event. [src: ev 999999 · 2026-12-01 08:00Z]`,
      `- A restricted call. [src: call r3 · 2026-12-01 08:00Z]`,
    ].join('\n')
    expect(verifyNoteCites(OK, stale).lines.map(l => l.mark)).toEqual(['ok', 'ok', 'uncited', 'missing', 'missing', 'unchecked'])
    seedPhase2()
    const v = verifyNoteCites(OK, stale)
    expect(v.lines.map(l => l.mark)).toEqual(['newer', 'newer', 'uncited', 'missing', 'missing', 'unchecked'])
    expect(v.lines[0].detail).toBe(`card #${NEON} is done since 2026-12-04, 2 newer events`)
    expect(v.lines[0].newer[0].event.id).toBe(ID['neon.done'])
    expect(v.lines[1].detail).toBe('decision 41 decided since 2026-12-04')
    expect(v.lines[3].detail).toBe(`card #${OTHER} not in this workspace's log`)
    expect(v.counts).toEqual({ ok: 0, newer: 2, missing: 2, uncited: 1, unchecked: 1 })
    // the same card IS in its own workspace's log
    expect(verifyNoteCites(EXAMPLE, `- x [src: card #${OTHER} · 2026-12-01 08:00Z]`).lines[0].mark).toBe('ok')
    // a reader allowed the restricted file gets a real answer (there is none here → missing)
    expect(verifyNoteCites(OK, '- r [src: call r3 · 2026-12-01 08:00Z]', { restricted: true }).lines[0].mark).toBe('missing')
    // the prompt copy shows the mark next to the line; the original text is untouched
    const marked = annotateNote(stale, v)
    expect(marked.split('\n')[0]).toContain(`⟨newer: card #${NEON} is done since 2026-12-04, 2 newer events⟩`)
    expect(marked.split('\n')[2]).toContain('⟨uncited: no source cited on this line⟩')
    expect(stripCiteMarks(marked)).toBe(stale)
  })

  it('a rebuild updates the stale lines, drops closed cards, and is deterministic', () => {
    const before = renderOpenLoopsFile(null, derive().block, 'Operation Kit Dev')
    seedPhase2()
    // the old list is now stale: its Neon line is marked newer
    expect(verifyNoteCites(OK, before).lines.filter(l => l.mark === 'newer').map(l => l.text.slice(0, 48))).toHaveLength(2)
    const after = renderOpenLoopsFile(before, derive().block, 'Operation Kit Dev')
    expect(after).not.toContain(`#${NEON}`) // done → not a loop
    const lock = after.split('\n').find(l => l.includes(`#${LOCK}`))!
    expect(lock).not.toContain('Decision 41') // decided → no longer pending
    expect(lock).toContain('Waiting on: Operation Kit Dev')
    expect(lock).toContain(`ev ${ID['lock.decided']}`)
    // every line of the rebuilt list checks out against the log
    expect(verifyNoteCites(OK, after).lines.filter(l => /^\d+\./.test(l.text)).every(l => l.mark === 'ok')).toBe(true)
    // same log, same input → same bytes
    expect(renderOpenLoopsFile(after, derive().block, 'Operation Kit Dev')).toBe(after)
  })

  it('flags a loop that has not moved for 3 days as STALE, from the log alone', () => {
    const later = deriveOpenLoops({ workspace: OK, cardIds: [AIREV], owner: 'Operator', botName: 'Dev', now: new Date('2026-12-08T00:00:00Z') })
    expect(later.loops[0].line).toContain('STALE since 2026-12-03. In AI review')
  })
})

describe('6. writing the notes', () => {
  const HAND_LOOPS = `# Open loops: Operation Kit Dev

Last reconciled: 2026-12-02.

## Waiting on Operator

1. **Neon** (#${NEON}). In review. Waiting on: Operator. Next: merge decision.
2. **Ask Dana about the invoice** (no card). Waiting on: Dana.
`
  const HAND_JOURNAL = `# Operation Kit Dev: journal

- 2026-12-03 18:00: Operator said the freeze starts Friday (#${LOCK}).
- 2026-11-29 10:00: Set up the deploy lock card (#${LOCK}).
`

  it('is off by default; a dry run computes without writing', () => {
    write(L_REL, HAND_LOOPS)
    expect(rebuildBotNotesFor(DEV, OK, { kbRoot: KB, now: NOW, chatBots: BOTS })).toEqual({ ok: false, reason: 'off' })
    const dry = rebuildBotNotesFor(DEV, OK, { kbRoot: KB, now: NOW, chatBots: BOTS, dryRun: true })
    expect(dry).toMatchObject({ ok: true, dryRun: true, openLoops: { changed: true, loops: 3, absent: [NOLOG] } })
    expect(read(L_REL)).toBe(HAND_LOOPS)
  })

  it('writes into the bot folder, keeps every hand-written word, and only adds cited lines', () => {
    setSetting(DERIVED_NOTES_SETTING, DEV)
    write(L_REL, HAND_LOOPS)
    write(J_REL, HAND_JOURNAL)
    const filesBefore = tree(KB)
    const r = rebuildBotNotesFor(DEV, OK, { kbRoot: KB, now: NOW, chatBots: BOTS })
    expect(r).toMatchObject({ ok: true, dryRun: false, openLoops: { changed: true, loops: 3 }, journal: { changed: true, added: 1, updated: 0 } })
    expect(tree(KB)).toEqual(filesBefore) // no new file, nothing outside the bot folder
    const loops = read(L_REL)
    // the old list is kept as written, below the derived block and the bot's own section
    expect(loops).toContain(KEPT_HEADING)
    expect(loops).toContain('2. **Ask Dana about the invoice** (no card). Waiting on: Dana.')
    expect(loops.indexOf(DERIVED_CLOSE)).toBeLessThan(loops.indexOf(BOT_NOTES_HEADING))
    expect(loops.indexOf(BOT_NOTES_HEADING)).toBeLessThan(loops.indexOf(KEPT_HEADING))
    // the digest still reads the owner's section from the derived block
    expect(waitingOnOwner(loops)!.items.map(i => /\(#(\d+),/.exec(i)![1])).toEqual([String(NEON), String(LOCK)])
    const journal = read(J_REL)
    expect(journal).toContain(HAND_JOURNAL.trim().split('\n')[2])
    expect(journal).toContain(HAND_JOURNAL.trim().split('\n')[3])
    expect(journal).toContain(`- 2026-11-30 09:00Z: #${OLD} Old finished card done. [src: card #${OLD} · ev ${ID['old.done']} · 2026-11-30 09:00Z]`)

    // the bot writes its next steps; new events arrive; a rebuild keeps the bot's words and updates the loops
    fs.writeFileSync(abs(L_REL), loops.replace('`- #<card>: <next step>`. The server never edits this section.', `\`- #<card>: <next step>\`. The server never edits this section.\n- #${LOCK}: ask Operator before Friday.`))
    seedPhase2()
    const r2 = rebuildBotNotesFor(DEV, OK, { kbRoot: KB, now: NOW, chatBots: BOTS })
    expect(r2).toMatchObject({ ok: true, openLoops: { changed: true, loops: 2 }, journal: { added: 3, updated: 0 } })
    const loops2 = read(L_REL)
    expect(loops2).toContain(`- #${LOCK}: ask Operator before Friday.`)
    expect(loops2.slice(0, loops2.indexOf(DERIVED_CLOSE))).not.toContain(`(#${NEON},`)
    const j2 = parseJournal(read(J_REL)).entries.map(e => e.text)
    expect(j2[0]).toContain('decision 41')
    expect(j2).toContain(HAND_JOURNAL.trim().split('\n')[2]) // the bot's line, in date order among the server's
    expect(j2.indexOf(HAND_JOURNAL.trim().split('\n')[2])).toBe(3)

    // nothing new in the log → nothing changes
    const r3 = rebuildBotNotesFor(DEV, OK, { kbRoot: KB, now: NOW, chatBots: BOTS })
    expect(r3).toMatchObject({ ok: true, openLoops: { changed: false }, journal: { changed: false, added: 0, updated: 0 } })
  })

  it('heals a server line whose words were changed, leaves a bot line citing the same event, and does not re-add archived events', () => {
    seedPhase2()
    const lines = deriveJournalLines(OK, OWNED)
    const doneLine = lines.find(l => l.eventId === ID['neon.done'])!
    const tampered = doneLine.line.replace('done.', 'still open, will switch itself back on.')
    const botLine = `- 2026-12-04 10:00: Told Operator Neon is done (#${NEON}). [src: ev ${ID['neon.done']} · 2026-12-04 08:05Z]`
    const m = mergeJournal(`# j\n\n${tampered}\n${botLine}\n`, lines, { botName: 'Dev', archivedIds: new Set([ID['old.done']]) })
    expect(m.updated).toBe(1)
    expect(m.text).toContain(doneLine.line)
    expect(m.text).not.toContain('switch itself back on')
    expect(m.text).toContain(botLine)
    expect(m.text).not.toContain(`ev ${ID['old.done']} `)
    expect(m.added).toBe(2) // merged PR + decision; the archived one and the healed one are not added
    expect(citedEventIds(m.text).has(ID['neon.merged'])).toBe(true)
  })

  it('refuses a folder in another workspace and a symlinked file', () => {
    setSetting(DERIVED_NOTES_SETTING, DEV)
    // the bot's notes sit in your-org (first by name): a rebuild FOR operationkit must not write there
    write(`workspaces/${EXAMPLE}/bots/${DEV}/open-loops.md`, HAND_LOOPS)
    expect(findBotMemoryDir(DEV, KB, OK)!.workspace).toBe(EXAMPLE)
    expect(rebuildBotNotesFor(DEV, OK, { kbRoot: KB, now: NOW, chatBots: BOTS })).toEqual({ ok: false, reason: 'wrong_workspace' })
    expect(read(`workspaces/${EXAMPLE}/bots/${DEV}/open-loops.md`)).toBe(HAND_LOOPS)
    fs.rmSync(path.join(KB, 'workspaces', EXAMPLE, 'bots'), { recursive: true })

    const outside = path.join(TMP, 'outside.md')
    fs.writeFileSync(outside, 'outside\n')
    fs.mkdirSync(abs(DIR), { recursive: true })
    fs.symlinkSync(outside, abs(J_REL))
    write(L_REL, HAND_LOOPS)
    expect(rebuildBotNotesFor(DEV, OK, { kbRoot: KB, now: NOW, chatBots: BOTS })).toEqual({ ok: false, reason: 'unsafe_path' })
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside\n')
  })
})

describe('7. prompt marks', () => {
  it('off: the prompt is unchanged; on: each stale or uncited line carries its mark, the file does not', () => {
    write(P_REL, `# Dev profile\n\n- 2026-12-02: Neon stays off until a person turns it on. [src: card #${NEON} · ev ${ID['neon.verdict']} · 2026-12-02 12:30Z]\n- 2026-12-01: Neon will switch itself back on.\n`)
    write(J_REL, `# j\n\n- 2026-12-02 12:30Z: PR 988 opened. [src: card #${NEON} · ev ${ID['neon.pr']} · 2026-12-02 11:00Z]\n`)
    write(L_REL, renderOpenLoopsFile(null, derive().block, 'Operation Kit Dev'))
    seedPhase2()
    const plain = botMemoryPromptBlock(ctx())
    expect(plain).toContain('Your memory')
    expect(plain).not.toContain('⟨')
    const plainLoops = openLoopsPromptBlock(ctx())
    expect(plainLoops).not.toContain('⟨')
    expect(plainLoops).toContain('One numbered line per loop')

    setSetting(CITE_MARKS_SETTING, '1')
    const marked = botMemoryPromptBlock(ctx())
    expect(marked).toContain(`⟨newer: card #${NEON} is done since 2026-12-04`)
    expect(marked).toContain('⟨uncited: no source cited on this line⟩')
    expect(marked).toContain('A marked line is a LEAD, not a fact')
    expect(marked).toMatch(/Marked this turn: profile\.md: 1 newer, 1 uncited of 2 lines; journal\.md: 1 newer of 1 lines\./)
    expect(read(P_REL)).not.toContain('⟨')
    const loops = openLoopsPromptBlock(ctx())
    expect(loops).toContain(`⟨newer: card #${NEON} is done since 2026-12-04`)

    // a derived list tells the bot not to edit the block, and where its own notes go
    setSetting(DERIVED_NOTES_SETTING, DEV)
    const derived = openLoopsPromptBlock(ctx())
    expect(derived).toContain('REBUILT by the server from the event log')
    expect(derived).toContain(BOT_NOTES_HEADING)
    expect(derived).not.toContain('One numbered line per loop')
  })

  it('a bot that writes its marked prompt copy back saves it without the marks', () => {
    const copy = `- 2026-12-02: PR 988 is open. [src: card #${NEON} · 2026-12-02 11:00Z] ⟨newer: card #${NEON} is done since 2026-12-04⟩\n- a rule ⟨uncited⟩\n`
    expect(contentForKbWrite(`${DIR}/profile.md`, copy).text).toBe(`- 2026-12-02: PR 988 is open. [src: card #${NEON} · 2026-12-02 11:00Z]\n- a rule\n`)
    // other knowledge pages are not touched
    expect(contentForKbWrite(`workspaces/${OK}/notes/x.md`, copy).text).toBe(copy)
  })
})
