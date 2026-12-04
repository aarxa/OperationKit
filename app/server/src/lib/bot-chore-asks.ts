/**
 * Bots do routine chores themselves (obj 902197).
 *
 * Incident (2026-12-04): Operation Kit Dev ended a reply with "Your one next
 * click: open PR 991 on GitHub, press Update branch, and merge once the checks
 * are green." The owner follows whatever a bot tells him, so a line like that
 * hands him a chore a bot can do. The rule: a bot does mechanical steps itself
 * (update a branch, wait for checks, merge through its safe merge tool, re-run
 * CI, fix a conflict or file a follow-up card) and asks a person ONLY for a real
 * decision.
 *
 * This file is the ONE source of that rule for every prompt surface:
 *  - `BOT_CHORE_RULE_LINES` / `BOT_CHORE_RULE_TEXT`: the words, used by the chat
 *    system prompt (engine.ts, which also serves card wakes and bot-to-bot
 *    wakes), the worker prompt (lib/human-voice.ts), the "stopping for the owner"
 *    rules (decision-prompt.ts) and the built-in Dev bot file.
 *  - `findChoreAsks(text)`: a deterministic detector for outgoing bot text that
 *    tells the person to press / click / merge / update a branch / open a PR /
 *    re-run checks. engine.ts runs it on every final chat answer (one rewrite
 *    nudge, then the answer is stored flagged); raise_decision runs it on a
 *    decision's options. Tests pin the incident sentence.
 *
 * The detector is narrow on purpose: it looks for an instruction AIMED AT THE
 * PERSON (an imperative, "you need to / you can …", "your next click"), not for
 * the words alone. "I merged PR 991", "I pressed Update branch" and "You can
 * press Send on the draft" are not flagged.
 */

/** What a person is still asked about. Everything else the bot does, then reports. */
export const HUMAN_ONLY_ASKS = [
  'money (spend, billing, payment)',
  'legal or contract questions',
  'product direction (what to build, what to drop)',
  'a credential or sign-in only they hold',
  'an irreversible or destructive action (deleting data, emailing a customer)',
  'a deploy where policy says they give the go-ahead',
] as const

export const BOT_CHORE_RULE_LINES: readonly string[] = [
  '**Do the chores yourself (obj 902197).** Never tell the person to click, press, open or run anything a bot can do: no "press Update branch", "open PR 123 on GitHub", "merge once the checks are green", "re-run the checks", "resolve the conflicts", "run this command".',
  '- A pull request that is behind, waiting on checks or ready to merge: do it with your merge tool if you have one (it updates the branch, waits for green checks and merges safely), then report what happened. Failing checks or a conflict: fix it on the branch, or file a follow-up card for it, then report.',
  '- If you have no tool for the step, file a card (or hand it to the bot that has the tool) and say which card has it. Do not hand the step to the person.',
  `- Ask the person only for a real decision: ${HUMAN_ONLY_ASKS.join('; ')}. Merging a reviewed, green PR with your merge tool is not one of these. Merged is not deployed: deploy rules are unchanged.`,
]

export const BOT_CHORE_RULE_TEXT = BOT_CHORE_RULE_LINES.join('\n')

export interface ChoreAsk {
  /** Short id of the pattern that matched. */
  kind: string
  /** The words that matched. */
  phrase: string
  /** The sentence they sit in (trimmed, max 240 chars). */
  sentence: string
}

/** Things a bot can do that a reply must never hand to the person. */
const CHORE_TARGET =
  String.raw`(?:update(?:\s+the)?\s+branch|squash(?:\s+and)?\s+merge|merge(?:\s+(?:the\s+)?(?:pr|pull\s+request|button|it))?|re-?run(?:\s+(?:the\s+)?(?:failed\s+)?(?:checks?|ci|jobs?|workflows?))?|rebase|resolve(?:\s+the)?\s+conflicts?|approve(?:\s+and\s+run|\s+the\s+(?:workflow|run))|close(?:\s+the)?\s+(?:pr|pull\s+request)|enable\s+auto-?merge)`

interface Pattern { kind: string; re: RegExp }

const PATTERNS: Pattern[] = [
  // "press Update branch", "click Merge", "hit the Squash and merge button"
  { kind: 'press_click', re: new RegExp(String.raw`\b(?:press|click|hit|tap|push)\b(?:\s+(?:on|the|a|that|its|green|"|'|“|‘|\*\*|\x60))*\s*${CHORE_TARGET}`, 'i') },
  // "your (one) next click / step: …"
  { kind: 'your_next_click', re: /\byour\s+(?:one\s+|only\s+)?next\s+(?:click|step|action)s?\b/i },
  // "open PR 991 on GitHub", "open the PR", "go to the pull request"
  { kind: 'open_pr', re: /(?:^|[,:;]\s*|\b(?:and|then|please|now|just|first)\s+)(?:open|go\s+to|visit|head\s+to)\s+(?:up\s+)?(?:the\s+)?(?:pr|pull\s+request)\b(?:\s*#?\d+)?(?:\s+on\s+github)?/i },
  { kind: 'open_github', re: /(?:^|[,:;]\s*|\b(?:and|then|please|now|just|first)\s+)(?:open|go\s+to|visit|head\s+to)\s+(?:it\s+)?(?:on\s+)?github\b/i },
  // "you need to / you can / you should / please … merge | update the branch | re-run …"
  { kind: 'you_do', re: new RegExp(String.raw`\b(?:you(?:'ll|\s+will)?\s+(?:need\s+to|have\s+to|should|can|could|must|may\s+want\s+to|just\s+need\s+to)|please|go\s+ahead\s+and|just)\s+(?:then\s+)?${CHORE_TARGET}`, 'i') },
  // "… and merge once the checks are green", "merge it when CI passes"
  { kind: 'merge_once_green', re: /\bmerge\b[^.!?\n]{0,30}\b(?:once|when|after)\b[^.!?\n]{0,30}\b(?:checks?|ci|green|pass(?:es)?)\b/i },
  // a sentence that STARTS with the chore as an imperative: "Update the branch, then …"
  { kind: 'imperative', re: new RegExp(String.raw`^(?:then\s+|next\s*[,:]?\s*|now\s+|first\s*[,:]?\s*|finally\s*[,:]?\s*)?${CHORE_TARGET}\b`, 'i') },
]

/** A sentence whose subject is the bot itself ("I merged …", "I'll update the branch …") reports, not asks. */
const SELF_SUBJECT = /^(?:i|i'm|i've|i'll|i'd|i\s+will|we|we've|we'll|it|this|that|the\s+bot|dev|operation\s+kit\s+dev|done|merged|updated)\b/i

function sentences(text: string): string[] {
  return text
    // drop fenced code: a command shown as evidence is not an instruction
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.replace(/^[\s>*\-•\d.)]+/, '').replace(/\*\*/g, '').trim())
    .filter(Boolean)
}

/**
 * Every place in `text` where the bot tells the person to do a mechanical step a
 * bot can do. Empty = clean. Deterministic, no model call.
 */
export function findChoreAsks(text: string | null | undefined): ChoreAsk[] {
  if (!text) return []
  const out: ChoreAsk[] = []
  for (const sentence of sentences(text)) {
    // "Should I merge PR 12?" is the bot asking for a go-ahead, not giving the person a chore.
    if (SELF_SUBJECT.test(sentence) || /^(?:should|shall|can|may)\s+i\b/i.test(sentence)) continue
    for (const p of PATTERNS) {
      // "Merge PR 904?" is the bot asking for a go-ahead (the short form of "Shall I merge?"), not an order.
      if (p.kind === 'imperative' && sentence.endsWith('?')) continue
      const m = p.re.exec(sentence)
      if (m) {
        out.push({ kind: p.kind, phrase: m[0].trim(), sentence: sentence.slice(0, 240) })
        break
      }
    }
  }
  return out
}

/** The one user-role nudge the chat loop sends when a final answer hands the person a chore. */
export function choreRewritePrompt(asks: readonly ChoreAsk[]): string {
  const quoted = asks.slice(0, 3).map(a => `"${a.sentence}"`).join('; ')
  return [
    '[platform check, not from the person] Your reply tells the person to do a mechanical step a bot can do: ' + quoted + '.',
    'Do it yourself now if one of your tools can (for a pull request: your merge tool updates the branch, waits for green checks and merges). If none can, file a card for it or say which bot or card will do it.',
    'Then write your reply again without asking the person to click, press, open, merge, update a branch, re-run checks or run a command. Ask them only for a real decision.',
  ].join(' ')
}

/**
 * raise_decision (obj 902197): the context, the question and each option's `next`
 * must not hand the person a chore. Option LABELS are not checked: "Merge now" as
 * a choice is the bot asking for a go-ahead, not giving an order. Empty = fine.
 */
export function decisionChoreErrors(briefing: { context?: unknown; question?: unknown; options?: unknown }): string[] {
  const errs: string[] = []
  const check = (where: string, v: unknown) => {
    const hit = typeof v === 'string' ? findChoreAsks(v)[0] : undefined
    if (hit) errs.push(`${where} asks the person to do a step a bot can do ("${hit.phrase}"). Do it yourself (or file a follow-up card) and raise a decision only for something only they can decide`)
  }
  check('context', briefing.context)
  check('question', briefing.question)
  if (Array.isArray(briefing.options)) {
    briefing.options.forEach((o, i) => {
      const opt = o as { key?: unknown; next?: unknown } | null
      check(`option ${typeof opt?.key === 'string' && opt.key ? opt.key : String.fromCharCode(65 + i)} next`, opt?.next)
    })
  }
  return errs
}
