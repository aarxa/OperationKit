/**
 * Chat ingesters (obj 902181, EVENT-LOG-MEMORY.md §5 "chat", "bot-messages",
 * "card-wakes, followups"). Every row here belongs to ONE person and goes to
 * `memory/people/<userId>.db`, never to a workspace file (§4 "Bot chats are not
 * workspace data"); the store refuses a chat kind anywhere else.
 *
 * Queued chat messages (`meta.queued`) are skipped: `deliverQueued` re-inserts
 * one with a new id when it is really sent, so only the delivered row is
 * logged, and a discarded queued message is never logged as sent.
 */
import type { MemoryEventInput, MemoryEventKind } from '../../../../../shared/memory-log.js'
import { isoFromDb, parseJson, personFile } from './core.js'
import { byFinish, byId, type MapResult, type Row, type TableIngester } from './driver.js'
import { headTail } from './sources-ops.js'

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : v == null ? null : String(v))
const BAD_TIME = { skip: 'bad_time' } as const
const NO_PERSON = { skip: 'no_person' } as const

/** `<user>:<bot>` for the main lane, `<user>:<bot>:<thread>` for a side thread. */
export function chatLaneKey(userId: number, slug: string, threadId: number | null | undefined): string {
  return threadId ? `${userId}:${slug}:${threadId}` : `${userId}:${slug}`
}

const CHAT_KINDS: Record<string, MemoryEventKind> = {
  user: 'chat.user',
  assistant: 'chat.assistant',
  tool: 'chat.tool',
  error: 'chat.error',
}

/** One agent_chat_messages row → its event (shared by the ingester and the undo / clear hook). */
export function chatMessageEvent(row: Row): { userId: number; event: MemoryEventInput } | null {
  const userId = num(row.user_id)
  const kind = CHAT_KINDS[String(row.role)]
  const at = isoFromDb(str(row.created_at))
  if (!userId || !kind || !at) return null
  const meta = parseJson(row.meta)
  const slug = String(row.agent_slug)
  const role = String(row.role)
  const toolName = str(row.tool_name)
  const actor = role === 'user' ? `user:${userId}` : role === 'error' ? 'system' : `bot:${slug}`
  return {
    userId,
    event: {
      uid: `agent_chat_messages:${row.id}`,
      occurred_at: at,
      kind,
      actor_type: role === 'user' ? 'person' : role === 'error' ? 'system' : 'bot',
      actor,
      chat_lane: chatLaneKey(userId, slug, num(row.thread_id)),
      title: role === 'tool' ? `Tool ${toolName ?? '?'}` : role === 'user' ? `Message to ${slug}` : role === 'error' ? `Chat error (${slug})` : `Reply from ${slug}`,
      body: String(row.content ?? ''),
      raw_ref: `table:agent_chat_messages#${row.id}`,
      meta: {
        source: 'agent_chat_messages', bot: slug, role, tool: toolName, provider: str(row.provider), model: str(row.model),
        thread_id: num(row.thread_id), message_kind: typeof meta.kind === 'string' ? meta.kind : null,
        ...(meta.owner_browser === true ? { owner_browser: true } : {}),
        ...(typeof meta.client_msg_id === 'string' ? { client_msg_id: meta.client_msg_id } : {}),
      },
    },
  }
}

export function isQueuedChatRow(row: Row): boolean {
  const meta = parseJson(row.meta)
  return meta.queued === 1 || meta.queued === true || meta.held === true
}

export const chatMessagesIngester: TableIngester = {
  source: 'agent_chat_messages',
  tables: ['agent_chat_messages'],
  ...byId('agent_chat_messages'),
  map(row): MapResult {
    if (isQueuedChatRow(row)) return { skip: 'queued' }
    const m = chatMessageEvent(row)
    if (!m) return BAD_TIME
    return [{ file: personFile(m.userId), event: m.event }]
  },
}

// ── bot-to-bot ─────────────────────────────────────────────────────────────

export const botMessagesIngester: TableIngester = {
  source: 'bot_messages',
  tables: ['bot_messages', 'bot_conversations'],
  read: (db, cursor, limit) =>
    db.prepare(
      `SELECT m.*, c.started_by_user_id AS conv_user_id, c.subject AS conv_subject
         FROM bot_messages m LEFT JOIN bot_conversations c ON c.id = m.conversation_id
        WHERE m.id > ? ORDER BY m.id LIMIT ?`,
    ).all(Number(cursor) || 0, limit) as Row[],
  cursorOf: row => String(row.id),
  map(row): MapResult {
    // The person whose thread this is: who started the conversation, else who the
    // message was sent for.
    const userId = num(row.conv_user_id) ?? num(row.origin_user_id) ?? num(row.sent_by_user_id)
    if (!userId) return NO_PERSON
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const kind: MemoryEventKind = row.kind === 'reply' ? 'bot.reply' : 'bot.message'
    const from = String(row.from_slug)
    return [{
      file: personFile(userId),
      event: {
        uid: `bot_messages:${row.id}`,
        occurred_at: at,
        kind,
        actor_type: 'bot',
        actor: `bot:${from}`,
        chat_lane: `bot:${String(row.conversation_id)}`,
        title: `${from} → ${str(row.to_slug) ?? '?'}${row.kind !== 'message' && row.kind !== 'reply' ? ` (${String(row.kind)})` : ''}${row.conv_subject ? `: ${String(row.conv_subject)}` : ''}`,
        body: String(row.body ?? ''),
        raw_ref: `table:bot_messages#${row.id}`,
        meta: {
          source: 'bot_messages', conversation_id: row.conversation_id, workspace: str(row.workspace), from, to: str(row.to_slug),
          message_kind: str(row.kind), depth: row.depth ?? 0, in_reply_to: row.in_reply_to ?? null, tool: str(row.tool_name),
        },
      },
    }]
  },
}

// ── card wakes and follow-ups (logged once they finish) ────────────────────

export const cardWakesIngester: TableIngester = {
  source: 'bot_card_wakes',
  tables: ['bot_card_wakes'],
  ...byFinish('bot_card_wakes', 'COALESCE(finished_at, created_at)', `status IN ('done','failed','skipped')`),
  map(row): MapResult {
    const userId = num(row.user_id)
    if (!userId) return NO_PERSON
    const at = isoFromDb(str(row.finished_at) ?? str(row.created_at))
    if (!at) return BAD_TIME
    const slug = String(row.slug)
    const skip = str(row.skip_reason)
    return [{
      file: personFile(userId),
      event: {
        uid: `bot_card_wakes:${row.id}`,
        occurred_at: at,
        kind: 'bot.card_wake',
        actor_type: 'bot',
        actor: `bot:${slug}`,
        card_id: num(row.objective_id),
        chat_lane: row.thread_id ? chatLaneKey(userId, slug, num(row.thread_id)) : null,
        title: `Card wake for ${slug} on #${String(row.objective_id)} (${String(row.need_kind)}): ${String(row.status)}${skip ? ` (${skip})` : ''}`,
        body: str(row.need_why) ?? '',
        raw_ref: `table:bot_card_wakes#${row.id}`,
        meta: {
          source: 'bot_card_wakes', bot: slug, workspace: str(row.workspace), need_kind: str(row.need_kind), status: str(row.status),
          attempts: row.attempts ?? 0, reply_message_id: row.reply_message_id ?? null, ...(skip ? { reason: skip } : {}),
        },
      },
    }]
  },
}

export const followupsIngester: TableIngester = {
  source: 'bot_followups',
  tables: ['bot_followups'],
  ...byFinish('bot_followups', 'COALESCE(finished_at, fired_at, created_at)', `status IN ('fired','failed','cancelled','dropped')`),
  map(row): MapResult {
    const userId = num(row.user_id)
    if (!userId) return NO_PERSON
    const at = isoFromDb(str(row.finished_at) ?? str(row.fired_at) ?? str(row.created_at))
    if (!at) return BAD_TIME
    const slug = String(row.agent_slug)
    const why = str(row.end_reason) ?? str(row.fire_reason)
    return [{
      file: personFile(userId),
      event: {
        uid: `bot_followups:${row.id}`,
        occurred_at: at,
        kind: 'bot.followup',
        actor_type: 'bot',
        actor: `bot:${slug}`,
        card_id: num(row.card_id),
        chat_lane: chatLaneKey(userId, slug, num(row.thread_id)),
        title: `Follow-up by ${slug}: ${String(row.status)}${why ? ` (${why})` : ''}`,
        body: headTail(str(row.note)),
        raw_ref: `table:bot_followups#${row.id}`,
        meta: {
          source: 'bot_followups', bot: slug, workspace: str(row.workspace), status: str(row.status), due_at: str(row.due_at), hop: row.hop ?? 1,
          cancelled_by: str(row.cancelled_by), reply_message_id: row.reply_message_id ?? null, ...(why ? { reason: why } : {}),
        },
      },
    }]
  },
}

export const CHAT_INGESTERS: TableIngester[] = [chatMessagesIngester, botMessagesIngester, cardWakesIngester, followupsIngester]
