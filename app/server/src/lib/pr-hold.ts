/**
 * A pull request marked "hold" is never merged by a bot (obj 902197).
 *
 * The owner's per-PR deny list, on GitHub itself: a label named `hold`,
 * `on hold`, `on-hold`, `do not merge`, `do-not-merge`, `dnm`, `no merge` or
 * `wip` (any case, `-` / `_` / space alike). Every bot merge path reads the
 * PR's labels in the same `gh pr view` that reads its state and refuses before
 * the merge call: the Dev merge (`services/dev-ops/merge.ts`, its queue tick
 * included), the repo merge (`services/dev-ops/repo-merge.ts`) and the grant /
 * standing / Full Auto merge (`services/grant-merge.ts`). The reserved list
 * (PR 645, `grant_merge_reserved_prs`) is the other deny list and is unchanged.
 */

/** `gh pr view --json` fields every bot merge read asks for. */
export const MERGE_READ_FIELDS = 'state,mergeStateStatus,labels'

const HOLD = new Set(['hold', 'on hold', 'do not merge', 'dnm', 'no merge', 'wip', 'onhold', 'donotmerge'])

function norm(name: string): string {
  return name.trim().toLowerCase().replace(/[-_\s]+/g, ' ')
}

/** The first hold label on the PR, or null. Accepts gh's `[{name}]` or plain strings. */
export function holdLabelOf(labels: unknown): string | null {
  if (!Array.isArray(labels)) return null
  for (const l of labels) {
    const name = typeof l === 'string' ? l : typeof (l as { name?: unknown })?.name === 'string' ? (l as { name: string }).name : ''
    if (name && HOLD.has(norm(name))) return name
  }
  return null
}

export function holdMessage(prNumber: number, repo: string, label: string): string {
  return `PR #${prNumber} on ${repo} carries the "${label}" label, so no bot merges it. Remove the label on GitHub when it may merge. Nothing was merged.`
}
