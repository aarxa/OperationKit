/**
 * Prompt marks for bot memory files (obj 902187, docs/design/EVENT-LOG-MEMORY.md
 * §10 + §13 step 3). Off unless `settings.memory_cite_marks = '1'`.
 *
 * `botMemoryPromptBlock` and `openLoopsPromptBlock` pass each file's text
 * through `markNoteForPrompt` before framing it, so the bot reads
 * `⟨newer: card #902150 is done since 2026-12-04⟩` right next to the claim.
 * The file itself is never changed: the marks are in the prompt copy only, and
 * `contentForKbWrite` strips them again if the bot writes the copy back.
 */
import type Database from 'better-sqlite3'
import { annotateNote, marksSummary, verifyNoteCites, type VerifyOptions } from './cite-verify.js'
import { citeMarksEnabled } from './derived-notes.js'

export interface MarkedNote {
  text: string
  /** e.g. "2 newer, 1 uncited of 9 lines"; '' when every line checks out. */
  summary: string
}

/**
 * The note with marks, or null when marks are off, the file is not in a
 * workspace folder (a root-level `bots/<slug>/` has no log to check against),
 * or the check failed (the prompt then shows the plain copy, as before).
 */
export function markNoteForPrompt(db: Database.Database, workspace: string | null | undefined, text: string, opts: VerifyOptions = {}): MarkedNote | null {
  try {
    if (!workspace || !citeMarksEnabled(db)) return null
    const v = verifyNoteCites(workspace, text, opts)
    return { text: annotateNote(text, v), summary: marksSummary(v) }
  } catch (err) {
    console.warn(`[memory-cite] marks for a note in ${workspace} failed:`, err instanceof Error ? err.message : String(err))
    return null
  }
}

/** The rules a bot reads when its memory files carry marks. */
export function citeMarkRules(fileList: string): string[] {
  return [
    `- Lines in ${fileList} end with a cite into the event log: \`[src: card #<id> · ev <id> · YYYY-MM-DD HH:MMZ]\`. The server checked every cite for this turn and put a mark after any line that needs care: ⟨newer: …⟩ = the card or decision has moved on since the line was written; ⟨missing: …⟩ = the cite does not exist in this workspace's log; ⟨uncited⟩ = the line names no source. A marked line is a LEAD, not a fact: check the card or the log before you repeat it, and fix or re-cite the line when you know.`,
    '- The marks are added by the server for this turn only. Never write a ⟨…⟩ mark into a file; they are removed on save anyway.',
    '- When you add or change a line, end it with a cite: the card (`card #<id>`), the event (`ev <id>`) or decision (`decision <id>`) it came from, and the time (`YYYY-MM-DD HH:MMZ`, UTC). If you cannot name a source, write `[src: none]` rather than inventing one.',
  ]
}
