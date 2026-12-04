import { describe, expect, it } from 'vitest'
import { BOT_CHORE_RULE_TEXT, choreRewritePrompt, findChoreAsks } from './bot-chore-asks.js'

// obj 902197: outgoing bot text must never hand the person a mechanical GitHub step.
describe('findChoreAsks — flags chores aimed at the person', () => {
  it('flags the incident sentence (PR 991, 2026-12-04)', () => {
    const hits = findChoreAsks('Your one next click: open PR 991 on GitHub, press Update branch, and merge once the checks are green.')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].sentence).toContain('PR 991')
  })

  it.each([
    'Press Update branch on the PR.',
    'Click "Squash and merge" when you are ready.',
    'Hit the green Merge button.',
    'Open PR 991 on GitHub.',
    'Then open the pull request and approve the workflow.',
    'You need to update the branch first.',
    'You can merge it once CI is green.',
    'Please re-run the failed checks.',
    'Re-run the checks, then tell me.',
    'Resolve the conflicts in index.ts.',
    'Rebase onto main before merging.',
    'Just merge the PR.',
    'Go to GitHub and enable auto-merge.',
    'Merge it when the checks pass.',
    '- **Update the branch**, then wait for the checks.',
    'Your next step: merge PR 12.',
    'Can you press Update branch?',
    'Could you merge it once CI is green?',
  ])('flags: %s', text => {
    expect(findChoreAsks(text)).not.toEqual([])
  })
})

describe('findChoreAsks — leaves reports, real decisions and drafts alone', () => {
  it.each([
    'I merged PR 991 and the checks were green. It is not live until a deploy.',
    'I pressed Update branch; CI is running on the new head and I will merge on green.',
    "I'll update the branch and merge once the checks are green.",
    'Merged PR 991. Not deployed yet.',
    'Should I merge PR 12 now, or wait for the AI review?',
    'Merge PR 904?',
    'Merged. Deploy it too?',
    'Draft saved. You can press Send when you are happy with it.',
    'The follow-up card #902300 will open the pull request.',
    'The checks failed on lint; I filed card #902301 to fix them.',
    'Do you want to spend $40 on the Apify run?',
    '',
  ])('clean: %s', text => {
    expect(findChoreAsks(text)).toEqual([])
  })

  it('ignores a command shown inside a code fence', () => {
    expect(findChoreAsks('Evidence:\n```\ngh pr merge 991 --squash\n```\nI merged it.')).toEqual([])
  })

  it('null / undefined are clean', () => {
    expect(findChoreAsks(null)).toEqual([])
    expect(findChoreAsks(undefined)).toEqual([])
  })
})

describe('rule text', () => {
  it('names the chores and the real-decision list', () => {
    expect(BOT_CHORE_RULE_TEXT).toMatch(/Update branch/)
    expect(BOT_CHORE_RULE_TEXT).toMatch(/money/)
    expect(BOT_CHORE_RULE_TEXT).toMatch(/Merged is not deployed/)
  })

  it('the rewrite nudge quotes the flagged sentence and says to do it or file a card', () => {
    const p = choreRewritePrompt(findChoreAsks('Press Update branch on PR 5.'))
    expect(p).toContain('Press Update branch on PR 5.')
    expect(p).toMatch(/file a card/)
    expect(p).toMatch(/not from the person/)
  })
})

describe('decisionChoreErrors (raise_decision)', () => {
  it('refuses a decision whose option next hands the person a GitHub chore', async () => {
    const { decisionChoreErrors } = await import('./bot-chore-asks.js')
    const errs = decisionChoreErrors({
      context: 'PR 991 is behind main.',
      question: 'How do we land PR 991?',
      options: [
        { key: 'A', label: 'Land it', next: 'You press Update branch and merge once the checks are green.' },
        { key: 'B', label: 'Wait', next: 'I check again tomorrow.' },
      ],
    })
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatch(/^option A next/)
  })

  it('accepts a real decision, including a "Merge now" label and the type-in-chat wording', async () => {
    const { decisionChoreErrors } = await import('./bot-chore-asks.js')
    expect(decisionChoreErrors({
      context: 'The pricing page change is reviewed and green.',
      question: 'Do we raise the Pro price to $49 now?',
      options: [
        { key: 'A', label: 'Merge now', next: 'You type merge in this chat and I run it.' },
        { key: 'B', label: 'Hold', next: 'I keep the PR open until Monday.' },
      ],
    })).toEqual([])
  })
})
