/**
 * obj 901865 — Full Auto reuses the standing merge. With Full Auto ON in a
 * workspace, an ACTIVE merge grant there merges the bot's OWN passed card with
 * no per-grant "Merge without asking me each time" tick and no owner click,
 * through the unchanged sweep → decideStandingMergeApproval → mergeUnderGrant.
 *
 *  A. off (default): a merge grant without the tick merges nothing (today).
 *  B. on + active merge grant + pass + CI green + CLEAN → merged once, done,
 *     audited `standing:dev`, the chat line says Full Auto.
 *  C. on, every hard stop still refuses: production-issue card, PR 645, failed
 *     review, missing review (not judged), CI red, CI pending (wait, no merge).
 *  D. on but NO merge grant → nothing merges, no grant is written.
 *  E. on in ONE workspace never reaches another workspace's cards or grants.
 *  H. per bot: Full Auto on for ANOTHER bot here does not let dev's grant
 *     merge; the "all bots in this workspace" bulk action does, and turning
 *     dev off alone afterwards stops it again.
 *  F. an expired / revoked merge grant is not revived by Full Auto.
 *  G. auto_merge_enabled is never read or written.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-standing-merge-fa-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
// obj 901372: model an install whose SERVER has its own GitHub login, so both the
// CI look and the merge run through the (faked) server `gh`.
process.env.GH_TOKEN = 'test-server-login'
process.env.JWT_SECRET = 'test-secret-standing-merge-fa'
process.env.TRANSCRIPT_DIR = TMP
process.env.CC_REDACT_ENV_FILES = ''
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-standing-merge-fa-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'

// ── fake GitHub (same shape as grant-merge-tool.test.ts) ─────────────────────
interface FakePr {
  state: string
  mergeStateStatus: string
  headSha: string
  rollup: unknown[]
  required: string[]
}
const fake: { pr: FakePr; calls: string[][] } = {
  pr: { state: 'OPEN', mergeStateStatus: 'CLEAN', headSha: 'abc1234', rollup: [], required: [] },
  calls: [],
}

async function fakeExec(file: string, args: string[]): Promise<string> {
  fake.calls.push([file, ...args])
  if (file !== 'gh') throw new Error(`unexpected exec ${file}`)
  const p = fake.pr
  if (args[0] === 'api') {
    if (args.some(a => String(a).endsWith('/update-branch'))) {
      // GitHub update-branch (main's PR 896): a new head from the base, CI restarts on it.
      p.mergeStateStatus = 'CLEAN'
      p.headSha = 'def5678'
      p.rollup = [{ name: 'gate', status: 'IN_PROGRESS', conclusion: '' }]
      return '{}'
    }
    if (String(args[1]).endsWith('/protection')) throw new Error('HTTP 404 Not Found')
    return JSON.stringify(p.required.length ? [{ type: 'required_status_checks', parameters: { required_status_checks: p.required.map(c => ({ context: c })) } }] : [])
  }
  if (args[0] === 'pr' && args[1] === 'view') {
    const fields = args[args.indexOf('--json') + 1]
    if (fields === 'state,mergeStateStatus,labels') return JSON.stringify({ state: p.state, mergeStateStatus: p.mergeStateStatus })
    return JSON.stringify({ number: Number(args[2]), url: `https://github.com/acme/app/pull/${args[2]}`, headRefOid: p.headSha, baseRefName: 'main', statusCheckRollup: p.rollup, state: p.state })
  }
  if (args[0] === 'pr' && args[1] === 'merge') {
    p.state = 'MERGED'
    return ''
  }
  throw new Error(`unexpected gh ${args.join(' ')}`)
}

vi.mock('./ci-green-gate-github.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, defaultExec: (f: string, a: string[]) => fakeExec(f, a) }
})
vi.mock('./worktree-reaper.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, scheduleObjectiveWorktreeReap: () => {} }
})
vi.mock('./session-manager.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, sendFollowUp: (s: string) => s }
})

const { initDb, getDb } = await import('../db/index.js')
const { createGrant, revokeGrant, DelegationError } = await import('./delegated-approvals.js')
const { clearRequiredChecksCache } = await import('./ci-green-gate-github.js')
const { clearInstalledChatBotCache } = await import('./bots/card-owner.js')
const { chatBotGrantName } = await import('./agent-chat/grant-merge-tool.js')
const { seedExistingBotsOnce } = await import('./agent-chat/bot-workspaces.js')
const { createWorkspace } = await import('./workspaces.js')
const { findAgent } = await import('./agent-chat/engine.js')
const sm = await import('./standing-merge.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const OWNER = 1
const ANN = 3 // a second admin, demoted in one test
const GROWTH = 'growth'
const OTHER = 'otherclient'

const GREEN = [
  { name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { context: 'harness/test-agent', state: 'PENDING' },
]

let seq = 0
function card(spec: { worker?: string; ownerBot?: string | null; status?: string; verdict?: string | null; prNumber?: number; repo?: string; session?: string; workspace?: string; origin?: string | null } = {}): number {
  seq += 1
  const n = spec.prNumber ?? 500 + seq
  const repo = spec.repo ?? 'acme/app'
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, agent_context, owner_bot, workspace, created_by, status, ai_review_verdict, type, pr_url, pr_number, ai_review_session_id, ai_review_iteration, origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'task', ?, ?, ?, 1, ?)`,
  ).run(
    `standing merge fixture ${seq}`,
    spec.worker ?? 'dev',
    spec.ownerBot ?? null,
    spec.workspace ?? GROWTH,
    OWNER,
    spec.status ?? 'review',
    spec.verdict === undefined ? 'pass' : spec.verdict,
    `https://github.com/${repo}/pull/${n}`,
    n,
    spec.session ?? `rev-${seq}`,
    spec.origin ?? 'manual',
  ).lastInsertRowid)
}

function grant(opts: { standing?: boolean; actions?: string[]; grantor?: { id: number; username: string }; now?: Date; expiresAt?: string } = {}) {
  const botName = chatBotGrantName(findAgent('dev')!)
  if (!botName) throw new Error('no grant identity for dev')
  return createGrant(getDb(), {
    grantor: opts.grantor ?? { id: OWNER, username: 'operator' },
    botName,
    agentSlug: 'dev',
    workspace: GROWTH,
    actions: opts.actions ?? ['merge'],
    expiresAt: opts.expiresAt ?? new Date(Date.now() + 7 * 86_400_000).toISOString(),
    allowedWorkspaces: [GROWTH],
    standingMerge: opts.standing ?? true,
    now: opts.now,
  })
}

const statusOf = (id: number) => (getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
const merges = () => fake.calls.filter(c => c[1] === 'pr' && c[2] === 'merge')
const audits = (id: number) => getDb().prepare('SELECT * FROM delegation_audit WHERE objective_id = ? ORDER BY id').all(id) as Loose[]
const notes = (id: number) =>
  getDb().prepare("SELECT * FROM activity_log WHERE objective_id = ? AND json_extract(metadata, '$.kind') = 'standing_merge_refused'").all(id) as Loose[]
const chat = () => getDb().prepare("SELECT * FROM agent_chat_messages WHERE agent_slug = 'dev' ORDER BY id").all() as Loose[]
const autoMergeSetting = () => (getDb().prepare("SELECT value FROM settings WHERE key = 'auto_merge_enabled'").get() as { value: string } | undefined)?.value
const notify = vi.fn()
const sweep = (extra: Partial<Parameters<typeof sm.runStandingMergeSweep>[0]> = {}) => sm.runStandingMergeSweep({ notify, ...extra })

/** Sweep three times (repeated poller ticks) and expect the one refusal, written once. */
async function expectRefusedOnce(id: number, code: string) {
  const first = await sweep()
  expect(first.find(r => r.objective_id === id)).toMatchObject({ outcome: 'refused', code })
  await sweep()
  await sweep()
  expect(merges()).toHaveLength(0)
  expect(statusOf(id)).toBe('review')
  const n = notes(id)
  expect(n).toHaveLength(1)
  expect(JSON.parse(n[0].metadata)).toMatchObject({ code, slug: 'dev' })
  return n[0]
}

beforeAll(() => {
  for (const slug of ['dev', 'other-bot']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: ${slug}\nsystem_prompt: You are ${slug}.\nknowledge_folders: []\ntools: [get_objective, list_objectives]\nversion: 1.0.0\nauthor: Test\n`)
  }
  clearInstalledChatBotCache()
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OWNER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'ann', 'x', 'admin')`).run(ANN)
  createWorkspace({ slug: GROWTH, name: 'Growth', default_agent_pool: ['general'] })
  createWorkspace({ slug: OTHER, name: 'Other client', default_agent_pool: ['general'] })
  seedExistingBotsOnce(['dev', 'other-bot'])
})

afterAll(() => {
  sm.stopStandingMergeSweeper()
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => {
  sm.resetStandingMergeState()
  notify.mockClear()
  clearRequiredChecksCache()
  fake.pr = { state: 'OPEN', mergeStateStatus: 'CLEAN', headSha: 'abc1234', rollup: GREEN, required: ['gate'] }
  fake.calls = []
  const db = getDb()
  db.prepare('DELETE FROM delegation_grants').run()
  db.prepare('DELETE FROM delegation_audit').run()
  db.prepare('DELETE FROM agent_chat_messages').run()
  db.prepare('DELETE FROM bot_full_auto').run()
  db.prepare("UPDATE objectives SET status = 'done' WHERE status = 'review'").run() // earlier fixtures out of the way
  db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(ANN)
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_merge_enabled', '0')").run()
  db.prepare("DELETE FROM settings WHERE key = 'grant_merge_reserved_prs'").run()
  delete process.env.CC_STANDING_MERGE_CI_WAIT_MINUTES
})


const { setBotFullAuto, setFullAutoForAllBots } = await import('./full-auto.js')

function mergeGrantIn(workspace: string, opts: { expiresAt?: string; now?: Date } = {}) {
  const botName = chatBotGrantName(findAgent('dev')!)
  if (!botName) throw new Error('no grant identity for dev')
  return createGrant(getDb(), {
    grantor: { id: OWNER, username: 'operator' },
    botName,
    agentSlug: 'dev',
    workspace,
    actions: ['merge'],
    expiresAt: opts.expiresAt ?? new Date(Date.now() + 7 * 86_400_000).toISOString(),
    allowedWorkspaces: [GROWTH, OTHER],
    standingMerge: false,
    now: opts.now,
  })
}
// Full Auto is per bot: by default these tests switch it for `dev`, the grant's bot.
const fullAuto = (workspace: string, enabled: boolean, slug = 'dev') => setBotFullAuto(getDb(), { workspace, slug, enabled, actor: 'operator', userId: OWNER })
const grantCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM delegation_grants').get() as { n: number }).n

describe('A. Full Auto off (default) → unchanged', () => {
  it('a merge grant without the per-grant tick merges nothing', async () => {
    const g = mergeGrantIn(GROWTH)
    expect(g.standing_merge).toBe(false)
    const id = card()
    expect(await sweep()).toEqual([])
    expect(fake.calls).toHaveLength(0)
    expect(statusOf(id)).toBe('review')
    expect(audits(id)).toHaveLength(0)
  })
})

describe('B. Full Auto on + active merge grant → merged with no owner click', () => {
  it('merges the bot\'s own passed card once, marks it done, and says Full Auto', async () => {
    const g = mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    const id = card()
    expect(await sweep()).toEqual([{ objective_id: id, outcome: 'merged', grant_id: g.id }])
    await sweep()
    expect(merges()).toHaveLength(1)
    expect(merges()[0]).toEqual(expect.arrayContaining(['--squash', '--match-head-commit', 'abc1234']))
    expect(statusOf(id)).toBe('done')
    const used = audits(id).filter(a => a.event === 'approval_used')
    expect(used).toHaveLength(1)
    expect(used[0]).toMatchObject({ grant_id: g.id, agent_key_label: 'standing:dev' })
    expect(String(used[0].message_excerpt)).toContain('Full Auto is on')
    const msgs = chat()
    expect(msgs).toHaveLength(1)
    expect(msgs[0].content).toContain('with Full Auto on')
    expect(msgs[0].content).toContain('Merged, not live until you deploy.')
    expect(JSON.parse(msgs[0].meta)).toMatchObject({ kind: 'standing_merge', full_auto: true })
    // The grant itself was not changed.
    expect((getDb().prepare('SELECT standing_merge FROM delegation_grants WHERE id = ?').get(g.id) as { standing_merge: number }).standing_merge).toBe(0)
  })

  it('switching Full Auto off again stops it (next card is not merged)', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    fullAuto(GROWTH, false)
    const id = card()
    expect(await sweep()).toEqual([])
    expect(statusOf(id)).toBe('review')
  })
})

describe('C. Full Auto on: every hard stop still refuses', () => {
  it('a production-issue card is refused before any GitHub call', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    const id = card({ origin: 'production-issue' })
    await expectRefusedOnce(id, 'production_issue')
    expect(fake.calls).toHaveLength(0)
  })

  it('reserved PR 645 is refused before any GitHub call', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    await expectRefusedOnce(card({ prNumber: 645, repo: 'your-org/operationkit' }), 'reserved_pr')
    expect(fake.calls).toHaveLength(0)
  })

  it('a failed AI review is refused', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    await expectRefusedOnce(card({ verdict: 'fail' }), 'review_not_passed')
  })

  it('a missing AI review is not merged (not even looked at)', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    const id = card({ verdict: null })
    expect(await sweep()).toEqual([])
    expect(statusOf(id)).toBe('review')
    expect(merges()).toHaveLength(0)
  })

  it('red CI is refused', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    fake.pr.rollup = [{ name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE' }]
    await expectRefusedOnce(card(), 'ci_not_green')
  })

  it('pending CI waits and merges nothing', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    fake.pr.rollup = [{ name: 'gate', status: 'IN_PROGRESS', conclusion: '' }]
    const id = card()
    expect((await sweep())[0]).toMatchObject({ objective_id: id, outcome: 'waiting' })
    expect(merges()).toHaveLength(0)
    expect(statusOf(id)).toBe('review')
  })

  it('another bot\'s card is refused', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    await expectRefusedOnce(card({ ownerBot: 'other-bot' }), 'not_owned')
  })
})

describe('D. Full Auto on but no merge grant', () => {
  it('nothing merges and no grant is written behind the owner\'s back', async () => {
    fullAuto(GROWTH, true)
    const id = card()
    expect(await sweep()).toEqual([])
    expect(fake.calls).toHaveLength(0)
    expect(statusOf(id)).toBe('review')
    expect(grantCount()).toBe(0)
  })
})

describe('E. workspace isolation', () => {
  it('Full Auto on in one workspace does not merge another workspace\'s card under that workspace\'s grant', async () => {
    mergeGrantIn(OTHER)
    fullAuto(GROWTH, true)
    const id = card({ workspace: OTHER })
    expect(await sweep()).toEqual([])
    expect(statusOf(id)).toBe('review')
    expect(merges()).toHaveLength(0)
  })

  it('a grant in growth never merges a card in another workspace, even with Full Auto on in both', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    fullAuto(OTHER, true)
    const id = card({ workspace: OTHER })
    expect(await sweep()).toEqual([])
    expect(statusOf(id)).toBe('review')
    expect(merges()).toHaveLength(0)
  })
})

describe('F. ended grants are not revived', () => {
  it('an expired merge grant does nothing and posts nothing', async () => {
    const past = new Date(Date.now() - 10 * 86_400_000)
    mergeGrantIn(GROWTH, { now: past, expiresAt: new Date(past.getTime() + 86_400_000).toISOString() })
    fullAuto(GROWTH, true)
    const id = card()
    expect(await sweep()).toEqual([])
    expect(statusOf(id)).toBe('review')
    expect(chat()).toHaveLength(0)
  })

  it('a revoked merge grant does nothing', async () => {
    const g = mergeGrantIn(GROWTH)
    revokeGrant(getDb(), g.id, g.bot_name, 'operator')
    fullAuto(GROWTH, true)
    const id = card()
    expect(await sweep()).toEqual([])
    expect(statusOf(id)).toBe('review')
  })
})

describe('G. install-wide switches', () => {
  it('auto_merge_enabled is never written by a Full Auto merge', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true)
    card()
    await sweep()
    expect(merges()).toHaveLength(1)
    expect(autoMergeSetting()).toBe('0')
  })
})

describe('H. Full Auto is per bot', () => {
  it('on for another bot in the same workspace: dev\'s grant (no tick) merges nothing', async () => {
    mergeGrantIn(GROWTH)
    fullAuto(GROWTH, true, 'sales')
    const id = card()
    expect(await sweep()).toEqual([])
    expect(fake.calls).toHaveLength(0)
    expect(statusOf(id)).toBe('review')
  })

  it('"all bots in this workspace" turns dev on there too; dev off alone afterwards stops it', async () => {
    const g = mergeGrantIn(GROWTH)
    setFullAutoForAllBots(getDb(), { workspace: GROWTH, slugs: ['dev', 'sales'], enabled: true, actor: 'operator', userId: OWNER })
    const first = card()
    expect(await sweep()).toEqual([{ objective_id: first, outcome: 'merged', grant_id: g.id }])

    fullAuto(GROWTH, false, 'dev')
    fake.pr = { state: 'OPEN', mergeStateStatus: 'CLEAN', headSha: 'abc1234', rollup: GREEN, required: ['gate'] }
    const second = card()
    expect(await sweep()).toEqual([])
    expect(statusOf(second)).toBe('review')
  })
})
