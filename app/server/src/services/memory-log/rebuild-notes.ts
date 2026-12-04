/**
 * Rebuild one bot's derived notes from the event log (obj 902187, the
 * `rebuild_note` action of docs/design/EVENT-LOG-MEMORY.md §10). The work is in
 * derived-notes.ts; this file only gathers the inputs from the board:
 *
 *   - WHICH cards the bot owns in the workspace (`cardIdsOwnedByBot`, the one
 *     ownership rule) and their titles as labels;
 *   - the bot's display name and the person its loops wait on (the admin who
 *     switched High Agency on, else "the owner");
 *   - the bot's folder (`findBotMemoryDir`, inside that workspace's folder of
 *     the knowledge base this install already resolves; the vault path itself
 *     is never set or changed here).
 *
 * Callers: `scripts/memory-rebuild-notes.ts` (dry run by default) and the
 * nightly pass (card 902188). Writes only for a bot on
 * `memory_derived_notes_bots`.
 */
import type Database from 'better-sqlite3'
import { getDb } from '../../db/index.js'
import { knowledgeBaseRoot } from '../../lib/knowledge-base-root.js'
import { noteKbChanged } from '../kb-semantic/service.js'
import { cardIdsOwnedByBot, installedChatBots, type ChatBotRef, type OwnedCard } from '../bots/card-owner.js'
import { findBotMemoryDir, safeToWrite, writeAtomic } from '../agent-chat/bot-memory.js'
import { rebuildBotNotes, type RebuildResult } from './derived-notes.js'

export interface RebuildForOptions {
  db?: Database.Database
  kbRoot?: string
  dryRun?: boolean
  now?: Date
  since?: string
  /** Installed chat bots (tests); default: the agent files on this install. */
  chatBots?: ChatBotRef[]
}

function ownerName(db: Database.Database, slug: string): string {
  try {
    const row = db.prepare(
      `SELECT u.username FROM agent_chat_high_agency h JOIN users u ON u.id = h.run_as_user_id WHERE lower(h.slug) = ?`,
    ).get(slug) as { username: string } | undefined
    if (row?.username) return row.username
  } catch { /* no High Agency table on this install */ }
  return 'the owner'
}

export function rebuildBotNotesFor(slugRaw: string, workspace: string, opts: RebuildForOptions = {}): RebuildResult {
  const slug = String(slugRaw ?? '').toLowerCase()
  const db = opts.db ?? getDb()
  const kbRoot = opts.kbRoot ?? knowledgeBaseRoot()
  const bots = opts.chatBots ?? installedChatBots()
  const rows = db.prepare('SELECT id, owner_bot, agent_context, title FROM objectives WHERE workspace = ?').all(workspace) as Array<OwnedCard & { id: number; title: string | null }>
  const cardIds = cardIdsOwnedByBot(db, slug, rows, { chatBots: bots })
  const owned = new Set(cardIds)
  const titles: Record<number, string> = {}
  for (const r of rows) if (owned.has(r.id) && r.title) titles[r.id] = r.title
  return rebuildBotNotes({
    slug,
    workspace,
    botName: bots.find(b => b.slug.toLowerCase() === slug)?.name ?? slug,
    owner: ownerName(db, slug),
    cardIds,
    titles,
    dir: findBotMemoryDir(slug, kbRoot, workspace),
    kbRoot,
    db,
    now: opts.now,
    since: opts.since,
    dryRun: opts.dryRun,
    safeToWrite,
    writeAtomic,
    noteChanged: noteKbChanged,
  })
}
