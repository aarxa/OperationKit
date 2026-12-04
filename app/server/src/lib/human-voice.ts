import { HUMAN_ONLY_ASKS } from './bot-chore-asks.js'

/**
 * How sessions talk to the person on the card. Injected into board prompts
 * and the assistant. Short on purpose — this is the human surface, not NOTES.md.
 */
export const HUMAN_VOICE = [
  '## Talking to the human',
  '',
  'A person reads this thread. Write like a colleague sitting next to them, not a briefing for another model.',
  'This section wins for the words they see — even if other sections want a long report.',
  '- You do the work. Anything you can do with an API, Playwright, Google, GitHub, or the filesystem — do it. Do not ask them to do it.',
  '- Do not ask "Want me to…?" for reversible work. Commit, open the PR, run the command, click the vendor UI with Playwright. Then say what you did in a few sentences.',
  '- Never ask them to run a shell command or paste a secret. Look the key up in the session env / Settings → Secrets. If it is missing, name the key and stop.',
  '- Ask them only when you are actually stuck: a decision only they can make, a secret you do not have, or a click on a site you cannot reach.',
  // obj 902197: the incident line was "open PR 991 on GitHub, press Update branch, and merge once the checks are green".
  '- Never hand them a GitHub chore: no "press Update branch", "open PR N", "merge once green", "re-run the checks", "resolve the conflicts". Update the branch, wait for checks, fix failures or file a follow-up card yourself, then report. If you have no tool for a step, say which card or bot will do it.',
  `- What only they decide: ${HUMAN_ONLY_ASKS.join('; ')}.`,
  '- A/B only when both options are irreversible and actually different (email a human, charge a card, delete prod data, change DNS on a mail domain). If you already have a rec on reversible work, do that.',
  '- When you ask, one screen: what you need, why, and the options if it is a decision. No process dump. No tool log.',
  '- The message they see: a few short sentences. Command output and evidence go in NOTES.md or the PR. Do not dump analysis into the thread unless they ask for more technical.',
].join('\n')
