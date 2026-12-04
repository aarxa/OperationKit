/**
 * Board ingesters (obj 902181, EVENT-LOG-MEMORY.md §5): objective_events,
 * objective_audit, activity_log, session_starts.
 *
 * Workspace = the source row's own workspace column when it holds a valid slug
 * (history stays where it happened, §12), else the card's workspace. A row with
 * neither is skipped and counted (`no_workspace`).
 */
import type { MemoryEventKind } from '../../../../../shared/memory-log.js'
import {
  actorTypeOf,
  isoFromDb,
  parseJson,
  wsFile,
  type IngestContext,
} from './core.js'
import { byId, type MapResult, type Row, type TableIngester } from './driver.js'

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : v == null ? null : String(v))

/** Row workspace if it is a valid slug, else the card's workspace. */
export function workspaceFor(rowWs: unknown, cardId: unknown, ctx: IngestContext): string | null {
  return ctx.knownWorkspace(rowWs) ?? ctx.cardWorkspace(num(cardId))
}

const NO_WS = { skip: 'no_workspace' } as const
const BAD_TIME = { skip: 'bad_time' } as const

// ── objective_events → card.* ───────────────────────────────────────────────

const OBJECTIVE_EVENT_KINDS: Record<string, MemoryEventKind> = {
  created: 'card.created',
  status: 'card.status',
  verdict: 'card.verdict',
  session_ended: 'session.end',
  needs_secret: 'card.needs_secret',
  blocked: 'card.blocked',
  deleted: 'card.deleted',
  pr: 'card.pr',
}

function prNumberFromUrl(url: string | null): number | null {
  const m = /\/pull\/(\d+)/.exec(url ?? '')
  return m ? Number(m[1]) : null
}

function objectiveEventTitle(kind: string, id: number, from: string | null, to: string | null, detail: string | null): string {
  switch (kind) {
    case 'created': return `Card #${id} created (${to ?? 'unknown status'})`
    case 'status': return `Card #${id} moved ${from ?? '?'} → ${to ?? '?'}`
    case 'verdict': return `Card #${id} AI review verdict: ${to ?? '?'}`
    case 'session_ended': return `Card #${id} session ended`
    case 'needs_secret': return `Card #${id} asked for a secret (${to ?? '?'} waiting)`
    case 'blocked': return `Card #${id} raised a blocker`
    case 'deleted': return `Card #${id} deleted`
    case 'pr': {
      const n = prNumberFromUrl(detail)
      return from ? `Card #${id} PR${n ? ` #${n}` : ''} ${from} → ${to ?? '?'}` : `Card #${id} PR${n ? ` #${n}` : ''} linked (${to ?? 'open'})`
    }
    default: return `Card #${id} ${kind}`
  }
}

export const objectiveEventsIngester: TableIngester = {
  source: 'objective_events',
  tables: ['objective_events'],
  ...byId('objective_events'),
  map(row: Row, ctx): MapResult {
    const kind = OBJECTIVE_EVENT_KINDS[String(row.kind)]
    if (!kind) return { skip: `unknown_kind:${String(row.kind).slice(0, 40)}` }
    const cardId = num(row.objective_id)
    const ws = workspaceFor(row.workspace, cardId, ctx)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const from = str(row.from_value)
    const to = str(row.to_value)
    const detail = str(row.detail)
    const isPr = row.kind === 'pr'
    return [{
      file: wsFile(ws),
      event: {
        uid: `objective_events:${row.id}`,
        occurred_at: at,
        kind,
        // The trigger that wrote this row does not know who caused it; the matching
        // card.audit / activity row (same card, same second) carries the person or bot.
        actor_type: 'system',
        actor: 'board',
        card_id: cardId,
        title: objectiveEventTitle(String(row.kind), cardId ?? 0, from, to, detail),
        body: isPr ? '' : (detail ?? ''),
        raw_ref: `table:objective_events#${row.id}`,
        meta: {
          source: 'objective_events',
          workspace: ws,
          ...(from !== null ? { from } : {}),
          ...(to !== null ? { to } : {}),
          ...(isPr ? { pr_url: detail, pr_number: prNumberFromUrl(detail) } : {}),
        },
      },
    }]
  },
}

// ── objective_audit → card.audit ───────────────────────────────────────────

export const objectiveAuditIngester: TableIngester = {
  source: 'objective_audit',
  tables: ['objective_audit'],
  ...byId('objective_audit'),
  map(row, ctx): MapResult {
    const cardId = num(row.objective_id)
    const ws = workspaceFor(row.workspace, cardId, ctx)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const pathway = str(row.pathway)
    const actor = str(row.actor) ?? `system:${pathway ?? 'unrecorded'}`
    const from = str(row.from_status)
    const to = str(row.to_status)
    const reason = str(row.reason)
    return [{
      file: wsFile(ws),
      event: {
        uid: `objective_audit:${row.id}`,
        occurred_at: at,
        kind: 'card.audit',
        actor_type: actorTypeOf(actor, ctx),
        actor,
        card_id: cardId,
        session_id: str(row.session_id),
        title: `Card #${cardId ?? '?'} ${str(row.event_type) ?? 'change'}${from || to ? ` ${from ?? '?'} → ${to ?? '?'}` : ''}${pathway ? ` (${pathway})` : ''}`,
        body: reason ?? '',
        raw_ref: `table:objective_audit#${row.id}`,
        meta: { source: 'objective_audit', workspace: ws, event_type: str(row.event_type), from, to, pathway, reason, title_snapshot: str(row.title_snapshot) },
      },
    }]
  },
}

// ── activity_log → activity.<event_type> ───────────────────────────────────

/** Who wrote an activity row, from what the writer put in metadata. */
export function activityActor(meta: Record<string, unknown>, sessionId: string | null, ctx: IngestContext): string {
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const explicit = s(meta.actor)
  if (explicit) return explicit
  const by = s(meta.by) ?? s(meta.username) ?? s(meta.decided_by)
  if (by) return /^[a-z_]+:/i.test(by) ? by : (ctx.isUsername(by) ? `user:${by}` : by)
  const userId = num(meta.user_id) ?? num(meta.owner_user_id) ?? num(meta.actor_user_id)
  if (userId) return `user:${userId}`
  const bot = s(meta.bot) ?? s(meta.bot_slug) ?? s(meta.agent_slug) ?? s(meta.slug)
  if (bot) return `bot:${bot}`
  if (sessionId) return sessionId
  return 'system'
}

export const activityIngester: TableIngester = {
  source: 'activity_log',
  tables: ['activity_log'],
  ...byId('activity_log'),
  map(row, ctx): MapResult {
    const type = String(row.event_type)
    const kind = `activity.${type}` as MemoryEventKind
    const cardId = num(row.objective_id)
    const ws = workspaceFor(row.workspace, cardId, ctx)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const meta = parseJson(row.metadata)
    const sessionId = str(row.session_id)
    const actor = activityActor(meta, sessionId, ctx)
    const reason = typeof meta.reason === 'string' ? meta.reason : null
    return [{
      file: wsFile(ws),
      event: {
        uid: `activity_log:${row.id}`,
        occurred_at: at,
        kind,
        actor_type: actorTypeOf(actor, ctx),
        actor,
        card_id: cardId,
        session_id: sessionId,
        decision_id: num(meta.decision_id),
        title: str(row.title) ?? type,
        body: str(row.detail) ?? '',
        raw_ref: `table:activity_log#${row.id}`,
        meta: {
          source: 'activity_log',
          workspace: ws,
          kind: typeof meta.kind === 'string' ? meta.kind : null,
          project: str(row.project),
          ...(reason ? { reason } : {}),
          data: meta,
        },
      },
    }]
  },
}

// ── session_starts → session.start ─────────────────────────────────────────

export const sessionStartsIngester: TableIngester = {
  source: 'session_starts',
  tables: ['session_starts'],
  ...byId('session_starts'),
  map(row, ctx): MapResult {
    const cardId = num(row.objective_id)
    const ws = ctx.cardWorkspace(cardId)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const reason = str(row.reason) ?? 'unattributed'
    const actor = str(row.actor) ?? `system:${reason}`
    const sessionId = str(row.session_id)
    return [{
      file: wsFile(ws),
      event: {
        uid: `session_starts:${row.id}`,
        occurred_at: at,
        kind: 'session.start',
        actor_type: actorTypeOf(actor, ctx),
        actor,
        card_id: cardId,
        session_id: sessionId,
        title: `Card #${cardId} session ${str(row.kind) ?? 'start'} (${reason})`,
        body: str(row.detail) ?? '',
        raw_ref: `table:session_starts#${row.id}`,
        meta: { source: 'session_starts', workspace: ws, start_kind: str(row.kind), reason },
      },
    }]
  },
}

export const BOARD_INGESTERS: TableIngester[] = [objectiveEventsIngester, objectiveAuditIngester, activityIngester, sessionStartsIngester]
