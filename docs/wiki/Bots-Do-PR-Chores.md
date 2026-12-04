# Bots do the PR chores themselves (obj 902197)

**Rule:** a bot never tells a person to click, press, open, merge or run something a bot can do. It does the step, or files a follow-up card for it, and then reports. A person is asked only for a real decision.

## Why

On 2026-12-04 Operation Kit Dev ended a reply with *"Your one next click: open PR 991 on GitHub, press Update branch, and merge once the checks are green."* The owner follows what bots tell him, so a line like that hands him a chore. The words came from the card-wake rules, which told a woken bot to "tell the person the ONE next click it needs", and from the same line in Dev's own file.

## What a person is still asked

Only these, with a decision briefing (`raise_decision` / `POST /api/decisions`):

- money (spend, billing, payment)
- legal or contract questions
- product direction (what to build, what to drop)
- a credential or sign-in only they hold
- an irreversible or destructive action (deleting data, emailing a customer)
- a deploy where policy says they give the go-ahead

Everything else (update a branch, wait for checks, re-run CI, merge a green reviewed PR with a merge tool, fix a conflict or a failing check) the bot does itself, sends back to the card's worker, or files as a follow-up card.

## Where the rule lives

One source: `app/server/src/lib/bot-chore-asks.ts` (`BOT_CHORE_RULE_LINES`, `HUMAN_ONLY_ASKS`). It is used by:

| surface | file |
|---|---|
| every chat bot's system prompt (chat turns, card wakes, bot-to-bot wakes, follow-ups) — so every new bot inherits it | `services/agent-chat/engine.ts` `systemPromptFor` |
| the card-wake rules (the old "one next click" line is gone) | `services/agent-chat/card-wakes.ts` `cardWakeRules` |
| every worker session prompt ("Talking to the human") | `lib/human-voice.ts` |
| the "stopping for the owner" decision rules (workers, High Agency wakes, job dispositions) | `services/decision-prompt.ts` `stopForOwnerRules` |
| the built-in Operation Kit Dev file ("Do the chores yourself", "When a card wakes you") | `services/agent-chat/builtin/operation-kit-dev/agent.md` |

## Guards (so it does not come back)

- **Outgoing chat answers.** `findChoreAsks(text)` is a deterministic detector for an instruction aimed at the person: "press / click … Update branch / Merge / re-run", "your next click", "open PR 991 on GitHub", "you need to merge / update the branch / rebase", "merge once the checks are green", and a sentence that starts with the chore as an order. Reports ("I merged PR 991", "I pressed Update branch") and draft buttons ("you can press Send") are not flagged. `runModelLoop` runs it on every final answer: the first offender gets ONE rewrite nudge (a user-role `[platform check]` message: do it yourself or file a card, then rewrite) while a model round is left; a second offender is stored with `meta.chore_ask` (the pattern kinds) and logged `[chore-ask]`. A clean rewrite is stored with `meta.chore_rewritten`. Kill switch: `settings.bot_chore_guard_enabled = '0'` (no row = on, read at point of use).
- **Decisions.** `raise_decision` refuses a briefing whose context, question or an option's `next` hands the person a chore (`decisionChoreErrors`). Option labels such as "Merge now" are fine: that is the bot asking for a go-ahead.
- **Tests.** `lib/bot-chore-asks.test.ts` pins the incident sentence and the false positives; `services/agent-chat/chore-guard.test.ts` covers the loop nudge, the flag, the kill switch, the system prompt and the card-wake rules.

## The safe merge path

Bots merge through server tooling that holds the GitHub credential; no bot ever gets a token. The paths that already existed are unchanged in their walls: `dev_merge_pr` (Dev's own cards), `dev_merge_repo_pr` / `dev_refresh_pr_ci` (repos an admin granted), `merge_approved_pr` and the standing / Full Auto sweep (merge grants). Each one:

- updates a behind branch with GitHub's update-branch, pinned to the head it read (a merge from main, never a rebase or force push), then waits for checks in a background queue;
- merges only when every check is finished green (required checks readable, zero checks refuses, CodeQL high/critical outside tests refuses on the repo path), GitHub says `CLEAN` / `HAS_HOOKS`, and the head is the one it checked (`--match-head-commit`);
- never uses `--admin`, never turns on GitHub auto-merge, never changes branch protection;
- refuses reserved PRs before any GitHub call (seed PR 645 + `grant_merge_reserved_prs` / `CC_GRANT_MERGE_RESERVED_PRS`), production-issue, Strategy and money-path cards, and a failed review;
- never deploys: merged is not live until a deploy.

**New in obj 902197:**

1. **A PR marked hold is never merged by a bot.** A label named `hold`, `on hold`, `do not merge`, `dnm`, `no merge` or `wip` (any case; `-`, `_` and spaces alike) is read in the same `gh pr view` as the PR state (`lib/pr-hold.ts`, `MERGE_READ_FIELDS`) and refuses with `pr_on_hold` on all three paths (`dev-ops/merge.ts` including the waiting-merge tick, `dev-ops/repo-merge.ts`, `grant-merge.ts`). Remove the label on GitHub to let it merge.
2. **Dev merges its own green PRs on a card wake.** Before, the operator tools existed only in a live chat an admin typed, so a woken Dev could not merge and handed the step to the owner. Now a card wake (tool scope `chat`; never a bot-to-bot wake) keeps exactly `dev_merge_pr` and the read-only `dev_deploy_status` (`DEV_OPS_WAKE_FNS`, `devOpsWakeMergeGate` in `dev-ops/switch.ts`). Same bot switch (off = off everywhere), the wake's person must be an admin, plus its own kill switch `settings.dev_ops_wake_merge_enabled = '0'` (no row = on). Deploy, Cloudflare, close and audit stay live-chat-only. Every merge wall above applies unchanged.

Not changed: Full Auto defaults, `auto_merge_enabled`, `auto_deploy_enabled`, secrets, branch protection, who may deploy. A person's own typed (VERIFIED owner) instruction still outranks bot-written card rules.
