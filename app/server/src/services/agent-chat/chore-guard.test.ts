// obj 902197: the chat loop's outgoing chore-ask guard. A final answer that hands
// the person a mechanical GitHub step gets ONE rewrite nudge; a second offender is
// stored flagged. A clean answer passes through untouched with one model call.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'chore-guard-'))
process.env.DB_PATH = path.join(TMP_DIR, 'cc.db')
process.env.JWT_SECRET = 'chore-guard-test-secret-0123456789abcdef'

const { initDb, getDb } = await import('../../db/index.js')
const { runModelLoop, choreGuardEnabled, systemPromptFor } = await import('./engine.js')

beforeAll(() => { initDb() })
afterAll(() => { fs.rmSync(TMP_DIR, { recursive: true, force: true }) })

const INCIDENT = 'Your one next click: open PR 991 on GitHub, press Update branch, and merge once the checks are green.'

function scripted(replies: string[]) {
  const seen: Array<Array<{ role: string; content: unknown }>> = []
  const provider = {
    id: 'stub', model: 'stub-1', label: 'Stub',
    complete: async (req: { messages: Array<{ role: string; content: unknown }> }) => {
      seen.push(req.messages.map(m => ({ ...m })))
      return { content: replies.shift() ?? '(empty)', toolCalls: [] }
    },
  }
  return { provider, seen }
}

async function run(replies: string[]) {
  const { provider, seen } = scripted(replies)
  const records: Array<{ role: string; content: string; meta: Record<string, unknown> | null }> = []
  const r = await runModelLoop({
    provider: provider as any, system: 'sys', convo: [{ role: 'user', content: 'is PR 991 in?' }], tools: [] as any,
    agent: { slug: 'operation-kit-dev', name: 'Dev', tools: [] } as any,
    ctx: { userId: 1, username: 'operator', workspace: 'operationkit', agent: { slug: 'operation-kit-dev' } } as any,
    mcpTools: { specs: [], targets: new Map() } as any,
    record: m => { records.push(m as any) },
  })
  return { r, seen, records }
}

describe('chat loop chore guard (obj 902197)', () => {
  it('nudges once on the incident reply and stores the rewrite', async () => {
    const { r, seen, records } = await run([INCIDENT, 'I filed card #902300 to update and merge PR 991 once its checks are green; nothing is needed from you.'])
    expect(r.kind).toBe('answered')
    expect(seen).toHaveLength(2)
    const nudge = seen[1][seen[1].length - 1]
    expect(nudge.role).toBe('user')
    expect(String(nudge.content)).toMatch(/platform check/)
    expect(String(nudge.content)).toContain('press Update branch')
    const answers = records.filter(m => m.role === 'assistant')
    expect(answers).toHaveLength(1)
    expect(answers[0].content).toContain('#902300')
    expect(answers[0].meta).toMatchObject({ chore_rewritten: true })
    expect(answers[0].content).not.toContain('press Update branch')
  })

  it('a second offender is stored, flagged with the pattern kinds', async () => {
    const { seen, records } = await run([INCIDENT, 'Please press Update branch on PR 991.'])
    expect(seen).toHaveLength(2)
    const a = records.find(m => m.role === 'assistant')!
    expect(a.meta).toMatchObject({ chore_nudged: true })
    expect(a.meta!.chore_ask).toEqual(expect.arrayContaining(['press_click']))
  })

  it('a clean reply is one model call, unflagged', async () => {
    const { seen, records } = await run(['I merged PR 991 (checks green). Not deployed yet.'])
    expect(seen).toHaveLength(1)
    const a = records.find(m => m.role === 'assistant')!
    expect(a.meta).toEqual({ provider_label: 'Stub' })
  })

  it("settings.bot_chore_guard_enabled = '0' switches the guard off", async () => {
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('bot_chore_guard_enabled', '0')").run()
    try {
      expect(choreGuardEnabled()).toBe(false)
      const { seen } = await run([INCIDENT])
      expect(seen).toHaveLength(1)
    } finally {
      getDb().prepare("DELETE FROM settings WHERE key = 'bot_chore_guard_enabled'").run()
    }
    expect(choreGuardEnabled()).toBe(true)
  })

  it('every chat bot system prompt carries the rule', () => {
    const sys = systemPromptFor({ slug: 'x', name: 'X', system_prompt: 'You help.', knowledge_folders: [], tools: [] } as any, { username: 'operator', now: new Date('2026-12-04T10:00:00Z'), connectors: [] })
    expect(sys).toMatch(/Do the chores yourself/)
    expect(sys).toMatch(/press Update branch/)
  })
})

describe('card-wake rules never tell the person to click (obj 902197)', async () => {
  const { cardWakeRules } = await import('./card-wakes.js')
  const { findChoreAsks } = await import('../../lib/bot-chore-asks.js')
  it.each([['operation-kit-dev', 'chat'], ['other-bot', 'chat'], ['operation-kit-dev', 'own_cards'], ['other-bot', 'own_cards']] as const)('%s / %s', (botSlug, toolScope) => {
    const text = cardWakeRules({ person: 'operator', workspace: 'operationkit', cardId: 1, botSlug, toolScope })
    expect(text).not.toMatch(/next click|has to click/i)
    expect(findChoreAsks(text)).toEqual([])
    if (toolScope === 'chat') {
      expect(text).toMatch(/never operator's job/)
      expect(text.includes('dev_merge_pr')).toBe(botSlug === 'operation-kit-dev')
    }
  })
})

describe('a wake merge is the bot\'s own action (obj 902197)', () => {
  it('dev_merge_pr is a self action, so its card events never wake Dev again', async () => {
    const { SELF_ACTION_TOOLS } = await import('./card-wake-routing.js')
    expect(SELF_ACTION_TOOLS.has('dev_merge_pr')).toBe(true)
  })
})
