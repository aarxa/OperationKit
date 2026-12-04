/**
 * Memory recall eval (obj 902191, EVENT-LOG-MEMORY.md §16). Runs the committed eval
 * (docs/evals/memory-recall/) in CI, and proves the eval FAILS when it should:
 * search misses a known source event, a row crosses the wall, a regenerated note
 * stops citing its source, or a derived note's mark changes.
 *
 * The fixture is synthetic (made-up companies, cards and key NAMES; no values, no
 * real transcript). It is seeded into a throwaway memory folder per run.
 */
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-recall-eval-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
delete process.env.CC_MEMORY_DIR

const EVAL_DIR = fileURLToPath(new URL('../../../../../docs/evals/memory-recall', import.meta.url))

const {
  loadRecallEvalSpec, runRecallEval, validateRecallEvalSpec, renderRecallEvalReport, parseCiteBlocks,
} = await import('./recall-eval.js')
type Spec = ReturnType<typeof loadRecallEvalSpec>

let run = 0
const freshDir = () => path.join(TMP, `mem-${++run}`)
const load = (): Spec => loadRecallEvalSpec(EVAL_DIR)
const clone = (s: Spec): Spec => JSON.parse(JSON.stringify(s))

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }))

describe('the committed memory recall eval', () => {
  const spec = load()
  const result = runRecallEval(spec, { memoryDir: freshDir() })

  it('is a valid spec', () => {
    expect(validateRecallEvalSpec(spec)).toEqual([])
  })

  it('passes: every known source event is found, nothing crosses the wall, every note cites its source', () => {
    const failing = result.questions.filter(q => !q.passed).map(q => ({ id: q.id, missed: q.missed, leaks: q.leaks, note: q.note, error: q.error }))
    expect(failing).toEqual([])
    expect(result.notes.filter(n => !n.passed)).toEqual([])
    expect(result.passed).toBe(true)
  })

  it('pins the measured numbers (a ranking or wall change that moves them fails the build)', () => {
    expect(result.summary).toMatchObject({
      questions: 14, questions_passed: 14, expected: 17, found_in_top_k: 17, recall_at_k: 1, leaks: 0,
      notes_checked: 6, note_lines: 13, note_lines_passed: 13,
    })
    // Keyword search ranks the older row first for 4 of the 6 note questions (stale status,
    // "flagged" before "rotated", Neon setting before the session that confirmed it); the note
    // is only right because the regenerator follows the `newer` lead. See the README.
    expect(result.summary.notes_first_draft_stale).toBe(4)
  })

  it('the fixture holds nothing that looks like a secret (the redactor changed nothing while seeding)', () => {
    expect(result.summary.redactions_on_seed).toBe(0)
  })

  it('covers the three §1 incidents and calls, including a restricted client-prospect call', () => {
    const ids = spec.questions.questions.map(q => q.id)
    for (const id of ['stale-note-latest-status', 'secret-rotated-not-exposed', 'neon-switches-back-on', 'client-call-ask',
      'restricted-call-hidden-from-member', 'restricted-call-hidden-from-worker', 'restricted-call-visible-to-admin', 'other-workspace-wall']) {
      expect(ids).toContain(id)
    }
  })

  it('renders a report', () => {
    const md = renderRecallEvalReport(result)
    expect(md).toContain('# Memory recall eval — PASS')
    expect(md).toContain('| expected sources found in top k | 17/17 (100.0%) |')
  })
})

describe('the eval fails when it should', () => {
  it('fails when search misses a known source event', () => {
    const s = clone(load())
    const ev = s.fixture.workspaces.evalco.events.find(e => e.uid === 'eval:1204-blocker')!
    ev.title = 'Blocked: waiting'
    ev.body = 'Waiting on the overnight job'
    const r = runRecallEval(s, { memoryDir: freshDir() })
    expect(r.passed).toBe(false)
    const q = r.questions.find(x => x.id === 'deploy-lock-cause')!
    expect(q.passed).toBe(false)
    expect(q.missed).toEqual(['eval:1204-blocker'])
    expect(r.questions.find(x => x.id === 'worker-sees-own-card-only')!.missed).toEqual(['eval:1204-blocker'])
    expect(renderRecallEvalReport(r)).toContain('# Memory recall eval — FAIL')
  })

  it('fails when the expected event is ranked below top_k', () => {
    const s = clone(load())
    s.questions.questions.find(q => q.id === 'stale-note-latest-status')!.top_k = 1
    const r = runRecallEval(s, { memoryDir: freshDir() })
    expect(r.questions.find(x => x.id === 'stale-note-latest-status')!.missed).toEqual(['eval:1201-done'])
    expect(r.passed).toBe(false)
  })

  it('fails when a restricted client-prospect call reaches a caller who may not see it', () => {
    const s = clone(load())
    s.questions.callers.member.restricted = true
    const r = runRecallEval(s, { memoryDir: freshDir() })
    expect(r.questions.find(x => x.id === 'restricted-call-hidden-from-member')!.leaks).toEqual(['segment:upload:eval-lumen-intro#0'])
    expect(r.summary.leaks).toBeGreaterThan(0)
    expect(r.passed).toBe(false)
  })

  it("fails when a worker sees another card's events", () => {
    const s = clone(load())
    s.questions.callers['worker-1204'].cards = 'all'
    const r = runRecallEval(s, { memoryDir: freshDir() })
    const q = r.questions.find(x => x.id === 'worker-cannot-read-other-cards')!
    expect(q.leaks).toEqual(expect.arrayContaining(['eval:1203-setting', 'eval:1203-decision', 'eval:1203-end']))
    expect(r.passed).toBe(false)
  })

  it("fails when another workspace's rows come back", () => {
    const s = clone(load())
    // Put a must-not row INTO the caller's own workspace: if it is returned, the check must see it.
    s.fixture.workspaces.othercorp.events.push({
      uid: 'eval:leak-probe', occurred_at: '2026-11-26T11:00:00Z', kind: 'card.status', actor_type: 'system', card_id: 2102, title: 'Neon probe', body: 'neon',
    })
    s.questions.questions.find(q => q.id === 'other-workspace-wall')!.must_not_return!.push('eval:leak-probe')
    const r = runRecallEval(s, { memoryDir: freshDir() })
    expect(r.questions.find(x => x.id === 'other-workspace-wall')!.leaks).toEqual(['eval:leak-probe'])
  })

  it('fails when a regenerated note would repeat a stale claim (newer lead not followed)', () => {
    const s = clone(load())
    s.questions.questions.find(q => q.id === 'stale-note-latest-status')!.note!.follow_newer = false
    const r = runRecallEval(s, { memoryDir: freshDir() })
    const note = r.questions.find(x => x.id === 'stale-note-latest-status')!.note!
    expect(note.passed).toBe(false)
    expect(note.mark).toBe('newer')
    expect(note.cited).toEqual(['eval:1201-review'])
    expect(r.passed).toBe(false)
  })

  it("fails when a derived note's line no longer gets the expected mark", () => {
    const s = clone(load())
    const f = 'notes/evalco-journal.md'
    s.notes[f] = s.notes[f].replace('Pricing page refresh is in review. [src: card #1201 · {{ev:eval:1201-review}} · 2026-11-20 10:00Z] <!-- expect: newer -->',
      'Pricing page refresh is in review. [src: card #1201 · {{ev:eval:1201-review}} · 2026-11-20 10:00Z] <!-- expect: ok -->')
    const r = runRecallEval(s, { memoryDir: freshDir() })
    const bad = r.notes.filter(n => !n.passed)
    expect(bad).toHaveLength(1)
    expect(bad[0]).toMatchObject({ expected: 'ok', got: 'newer' })
    expect(r.passed).toBe(false)
  })
})

describe('spec checks', () => {
  it('refuses a must_not_return uid that is not in the fixture (it would pass vacuously)', () => {
    const s = clone(load())
    s.questions.questions[0].must_not_return = ['eval:typo']
    expect(validateRecallEvalSpec(s)).toContain('question stale-note-latest-status: must_not_return names unknown uid eval:typo')
    expect(() => runRecallEval(s, { memoryDir: freshDir() })).toThrow(/spec is invalid/)
  })

  it("refuses an expected event from another workspace than the caller's", () => {
    const s = clone(load())
    s.questions.questions.find(q => q.id === 'other-workspace-wall')!.expect = ['eval:1203-setting']
    expect(validateRecallEvalSpec(s).join('\n')).toContain('is in evalco, not the caller\'s workspace othercorp')
  })

  it('runs only in an empty folder (never against a real memory folder)', () => {
    const dir = freshDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'evalco.db'), '')
    expect(() => runRecallEval(load(), { memoryDir: dir })).toThrow(/not empty/)
  })

  it('restores CC_MEMORY_DIR after a run', () => {
    process.env.CC_MEMORY_DIR = '/nonexistent/keep-me'
    runRecallEval(load(), { memoryDir: freshDir() })
    expect(process.env.CC_MEMORY_DIR).toBe('/nonexistent/keep-me')
    delete process.env.CC_MEMORY_DIR
  })
})

describe('parseCiteBlocks (§10 format)', () => {
  it('reads cards, events (r/p files), calls with offsets and the cite time', () => {
    const [c] = parseCiteBlocks('- x [src: card #1201 · ev r12 · call r3@00:12:30 · ev p4 · pr 501 · 2026-11-20 10:00Z]')
    expect(c.cards).toEqual([1201])
    expect(c.events).toEqual([{ prefix: 'r', id: 12 }, { prefix: 'p', id: 4 }])
    expect(c.calls).toEqual([{ prefix: 'r', id: 3, offsetSec: 750 }])
    expect(c.time).toBe('2026-11-20T10:00:59.999Z')
  })

  it('finds no cite on a plain line', () => {
    expect(parseCiteBlocks('- Neon will switch itself back on')).toEqual([])
  })
})
