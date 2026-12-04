/**
 * Bot memory files are redacted like the event log (obj 902182, design
 * docs/design/EVENT-LOG-MEMORY.md §2 "Where memory lives now" + §7).
 *
 * A chat bot keeps its profile, journal, journal archive and open-loops list
 * as knowledge-base files it rewrites whole with `write_doc`. They go into the
 * bot's system prompt on every turn and live forever, so they get the same
 * write-time scrubber as the event log, and a write the scrubber cannot clean
 * is refused rather than saved raw.
 *
 * The file names are literal here (not imported from bot-memory.ts /
 * open-loops.ts, which import tools.ts, which imports this); the test pins
 * them to those modules' constants.
 */
import { redactForLog, type LogRedactResult } from './redact.js'
import { stripCiteMarks } from '../../../../shared/memory-cite.js'

const BOT_MEMORY_FILE = /(?:^|\/)bots\/[a-z0-9][a-z0-9_-]{0,63}\/(?:profile\.md|journal\.md|open-loops\.md|journal-archive\/[^/]+\.md)$/i

/** True for `…/bots/<slug>/{profile,journal,open-loops}.md` and `…/bots/<slug>/journal-archive/*.md`. */
export function isBotMemoryFile(relPath: string): boolean {
  return BOT_MEMORY_FILE.test(String(relPath ?? '').replace(/\\/g, '/'))
}

/**
 * The content to save for a knowledge-base write: redacted when `relPath` is a
 * bot memory file, unchanged otherwise. For a bot memory file the server's
 * prompt marks (`⟨newer: …⟩`, obj 902187) are stripped first: they are prompt
 * decoration, and a bot that writes its prompt copy back must not store them. Throws `LogRedactionError` when a bot
 * memory file cannot be redacted; the caller must not write.
 */
export function contentForKbWrite(relPath: string, content: string): LogRedactResult {
  if (!isBotMemoryFile(relPath)) return { text: content, count: 0 }
  return redactForLog(stripCiteMarks(content))
}
