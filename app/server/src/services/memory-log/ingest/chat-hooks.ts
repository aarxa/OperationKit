/**
 * The two hot-path hooks of the event log (obj 902181, EVENT-LOG-MEMORY.md §5
 * "chat" and §12 "Chat undo and clear"): an undo takes a just-sent message back
 * and "Clear chat" empties a lane, both by DELETING agent_chat_messages rows.
 * Before that delete, this hook appends the rows themselves (same uids the
 * ingester uses, so nothing is written twice) and one `chat.undone` /
 * `chat.cleared` event. The chat keeps working exactly as before: clearing a
 * chat is not forgetting it (a person who wants that uses a purge, §12).
 *
 * Never throws and never blocks the chat: a failure is counted on the
 * `chat-hooks` cursor row and logged. Off unless `memory_log_enabled = '1'`.
 */
import type Database from 'better-sqlite3'
import crypto from 'crypto'
import type { MemoryEventInput } from '../../../../../shared/memory-log.js'
import { StorageFailure, noteSourceFailure, personFile, writeRouted, type Routed } from './core.js'
import { chatLaneKey, chatMessageEvent, isQueuedChatRow } from './sources-chat.js'
import { memoryLogEnabled } from './settings.js'

export type ChatRemoval = 'undone' | 'cleared'

export interface ChatRemovalInput {
  userId: number
  slug: string
  threadId: number | null
  /** Who removed them: the person for a clear, the server for an undo. */
  actor: string
  reason: string
  /** Loaded only when the log is on. */
  rows: () => Array<Record<string, unknown>>
}

/** Record rows about to be deleted. Returns how many events were written (0 when off or on failure). */
export function noteChatRemoval(db: Database.Database, action: ChatRemoval, input: ChatRemovalInput): number {
  try {
    if (!memoryLogEnabled(db)) return 0
    const rows = input.rows().filter(r => !isQueuedChatRow(r))
    if (rows.length === 0) return 0
    const lane = chatLaneKey(input.userId, input.slug, input.threadId)
    const events: MemoryEventInput[] = []
    for (const r of rows) {
      const m = chatMessageEvent(r)
      if (m && m.userId === input.userId) events.push(m.event)
    }
    const ids = rows.map(r => Number(r.id)).filter(Number.isFinite).sort((a, b) => a - b)
    const digest = crypto.createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 16)
    events.push({
      uid: `chat_${action}:${lane}:${digest}`,
      occurred_at: new Date().toISOString(),
      kind: action === 'undone' ? 'chat.undone' : 'chat.cleared',
      actor_type: /^user:/.test(input.actor) ? 'person' : 'system',
      actor: input.actor,
      chat_lane: lane,
      title: action === 'undone' ? `Message taken back (${input.reason})` : `Chat cleared: ${ids.length} message${ids.length === 1 ? '' : 's'}`,
      raw_ref: `table:agent_chat_messages#${ids[0]}..${ids[ids.length - 1]}`,
      meta: { source: 'chat-hooks', bot: input.slug, thread_id: input.threadId, message_ids: ids, reason: input.reason },
    })
    const routed: Routed[] = events.map(event => ({ file: personFile(input.userId), event }))
    return writeRouted(db, 'chat-hooks', routed).written
  } catch (err) {
    noteSourceFailure(db, 'chat-hooks', err instanceof StorageFailure ? err.cause : err)
    return 0
  }
}
