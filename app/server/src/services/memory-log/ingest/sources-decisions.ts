/**
 * Decisions and standing rules → the event log (obj 902190,
 * docs/design/EVENT-LOG-MEMORY.md §5 "decisions" and §10 "Rules and who wrote them").
 *
 *   decision_changes  → decision.raised / decision.decided / decision.applied / decision.withdrawn
 *                       (the append-only change feed the `decisions` triggers write,
 *                       db/schema/decision-changes.ts; cursor = its id)
 *   decision_messages → decision.question (a person asked) / decision.answer (bot or system)
 *   outcome_rules     → rule.set when a person saves a standing rule,
 *                       rule.retired when one is removed (a second ingester, by deleted_at)
 *
 * Who stated it comes from SERVER data only: `decided_by` is the username the
 * decide route took from the cookie session (an install admin = the owner);
 * `outcome_rules.created_by` / `deleted_by` is the signed-in browser user who
 * clicked (an admin = the owner). Nothing in the decision or rule TEXT can
 * change the author. Every event carries `meta.author`, `meta.author_basis`,
 * `meta.rank` and `meta.scope`, so search and the rule resolver can tell an
 * owner's choice from a bot's ask.
 *
 * The activity_log ingester (card 902181) separately logs the `decision`
 * activity rows; those are the board's summary lines, these are the decision
 * records themselves.
 */
import { chosenLabel, type DecisionBriefing, type DecisionOption } from '@operationkit/shared'
import { RULE_RANK, type MemoryEventInput } from '../../../../../shared/memory-log.js'
import { buildRuleEvent, ruleAuthorship, type RuleAuthorship } from '../rules.js'
import { isoFromDb, wsFile, type IngestContext, type Routed } from './core.js'
import { byFinish, byId, type MapResult, type Row, type TableIngester } from './driver.js'

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)

const NO_WS = { skip: 'no_workspace' } as const
const BAD_TIME = { skip: 'bad_time' } as const

function workspaceOf(rowWs: unknown, cardId: number | null, ctx: IngestContext): string | null {
  return ctx.knownWorkspace(rowWs) ?? ctx.cardWorkspace(cardId)
}

function optionsOf(raw: unknown): DecisionOption[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.filter(o => o && typeof o === 'object' && typeof o.key === 'string') as DecisionOption[] : []
  } catch {
    return []
  }
}

function briefingOf(row: Row): DecisionBriefing {
  return {
    context: str(row.context) ?? '',
    question: str(row.question) ?? '',
    options: optionsOf(row.options),
    recommended: str(row.recommended) ?? '',
    recommended_why: str(row.recommended_why) ?? '',
  }
}

function briefingText(b: DecisionBriefing, rawNote: string | null): string {
  const lines: string[] = []
  if (b.context) lines.push(b.context)
  if (b.question) lines.push(`Question: ${b.question}`)
  for (const o of b.options) {
    lines.push(`${o.key}. ${o.label ?? ''}${o.next ? ` — next: ${o.next}` : ''}`)
  }
  if (b.recommended) lines.push(`Recommended: ${b.recommended}${b.recommended_why ? ` (${b.recommended_why})` : ''}`)
  if (!lines.length && rawNote) lines.push(rawNote)
  return lines.join('\n')
}

/** Who raised it: the bot that owns the ask, else the worker / owner per `source`. */
function raiser(row: Row): RuleAuthorship {
  const slug = str(row.agent_slug)
  const source = str(row.source)
  // No row records WHICH person raised an `owner`-source ask, so it is never credited to the owner.
  if (source === 'owner') return { author: 'system', basis: 'raised_by_owner_source_unattributed', actor_type: 'system', actor: 'server:decisions' }
  if (slug) return { author: 'bot', basis: `raised_by_${source ?? 'bot'}`, actor_type: 'bot', actor: `bot:${slug}` }
  return { author: 'worker', basis: `raised_by_${source ?? 'worker'}`, actor_type: 'worker', actor: `card:${num(row.objective_id) ?? '?'}` }
}

function authorMeta(who: RuleAuthorship): Record<string, unknown> {
  return { author: who.author, author_basis: who.basis, rank: RULE_RANK[who.author] }
}

/** One decision_changes row → its events (a backfill row can carry the whole life of the decision). */
export function mapDecisionChange(row: Row, ctx: IngestContext): MapResult {
  const decisionId = num(row.decision_id)
  if (!decisionId) return { skip: 'no_decision' }
  const cardId = num(row.objective_id)
  const ws = workspaceOf(row.workspace, cardId, ctx)
  if (!ws) return NO_WS
  const changedAt = isoFromDb(str(row.changed_at)) ?? isoFromDb(str(row.updated_at))
  if (!changedAt) return BAD_TIME
  const change = str(row.change) ?? 'update'
  const b = briefingOf(row)
  const q = b.question || str(row.raw_note)?.slice(0, 160) || '(no question)'
  const scope = cardId ? `card:${cardId}` : 'workspace'
  const rawRef = `table:decisions#${decisionId}`
  const baseMeta = {
    source: 'decision_changes',
    change_id: num(row.id),
    workspace: ws,
    scope,
    decision_source: str(row.source),
    agent_slug: str(row.agent_slug),
  }
  const ev = (part: string, e: Omit<MemoryEventInput, 'uid' | 'card_id' | 'decision_id' | 'raw_ref'>): Routed => ({
    file: wsFile(ws),
    event: { uid: `decision_changes:${row.id}:${part}`, card_id: cardId, decision_id: decisionId, raw_ref: rawRef, ...e },
  })
  const out: Routed[] = []
  const created = change === 'insert' || change === 'backfill'

  if (created || num(row.briefing_changed)) {
    const who = raiser(row)
    const at = created ? (isoFromDb(str(row.created_at)) ?? changedAt) : changedAt
    out.push(ev('raised', {
      occurred_at: at,
      kind: 'decision.raised',
      actor_type: who.actor_type,
      actor: who.actor,
      title: `${created ? 'Decision raised' : 'Decision briefing updated'} on card #${cardId ?? '?'}: ${q.slice(0, 200)}`,
      body: briefingText(b, str(row.raw_note)),
      meta: {
        ...baseMeta, ...authorMeta(who), ...(created ? {} : { update: 'briefing' }),
        question: b.question, options: b.options.map(o => ({ key: o.key, label: o.label })), recommended: b.recommended || null,
        incomplete: num(row.incomplete) === 1,
      },
    }))
  }

  const state = str(row.new_state)
  const old = str(row.old_state)
  if (state === 'decided' && (created || old !== 'decided')) {
    const by = str(row.decided_by)
    const who = by ? ruleAuthorship(ctx.db, { kind: 'decision', username: by }) : { author: 'system' as const, basis: 'unknown_decider', actor_type: 'system' as const, actor: 'system:decide' }
    const label = chosenLabel(b, str(row.chosen), str(row.decision_note)) ?? str(row.chosen) ?? '?'
    const opt = b.options.find(o => o.key === str(row.chosen))
    out.push(ev('decided', {
      occurred_at: isoFromDb(str(row.decided_at)) ?? changedAt,
      kind: 'decision.decided',
      actor_type: who.actor_type,
      actor: who.actor,
      title: `Decision on card #${cardId ?? '?'}: ${q.slice(0, 160)} → ${label.slice(0, 160)}`,
      body: [label, opt?.next ? `Next: ${opt.next}` : '', str(row.decision_note) ?? ''].filter(Boolean).join('\n'),
      meta: { ...baseMeta, ...authorMeta(who), decided_by: by, chosen: str(row.chosen), chosen_label: label },
    }))
  }

  const outcome = str(row.outcome)
  if (outcome && (created || outcome !== str(row.old_outcome) || str(row.outcome_text) !== str(row.old_outcome_text))) {
    out.push(ev('applied', {
      occurred_at: created ? (isoFromDb(str(row.updated_at)) ?? changedAt) : changedAt,
      kind: 'decision.applied',
      actor_type: 'system',
      actor: 'server:decision-apply',
      title: `Decision on card #${cardId ?? '?'} applied: ${outcome}`,
      body: str(row.outcome_text) ?? '',
      meta: { ...baseMeta, outcome },
    }))
  }

  const deliveredAt = str(row.delivered_at)
  if (deliveredAt && (created || deliveredAt !== str(row.old_delivered_at))) {
    out.push(ev('delivered', {
      occurred_at: isoFromDb(deliveredAt) ?? changedAt,
      kind: 'decision.applied',
      actor_type: 'system',
      actor: 'server:decision-delivery',
      title: `Decision on card #${cardId ?? '?'} delivered to ${str(row.delivered_to) ?? 'its bot'}`,
      body: '',
      meta: { ...baseMeta, delivery: true, delivered_to: str(row.delivered_to), delivered_user_id: num(row.delivered_user_id) },
    }))
  }

  if (state === 'withdrawn' && (created || old !== 'withdrawn')) {
    out.push(ev('withdrawn', {
      occurred_at: created ? (isoFromDb(str(row.updated_at)) ?? changedAt) : changedAt,
      kind: 'decision.withdrawn',
      actor_type: 'system',
      actor: 'server:decision-queue',
      title: `Decision on card #${cardId ?? '?'} withdrawn: ${q.slice(0, 160)}`,
      body: str(row.withdrawn_reason) ?? '',
      meta: { ...baseMeta, reason: str(row.withdrawn_reason) },
    }))
  }

  return out.length ? out : { skip: 'no_logged_change' }
}

export const decisionChangesIngester: TableIngester = {
  source: 'decision_changes',
  tables: ['decision_changes'],
  ...byId('decision_changes'),
  map: mapDecisionChange,
}

// ── decision_messages → decision.question / decision.answer ────────────────

export const decisionMessagesIngester: TableIngester = {
  source: 'decision_messages',
  tables: ['decision_messages', 'decisions'],
  read: (db, cursor, limit) => db.prepare(
    `SELECT m.*, d.workspace AS d_workspace, d.objective_id AS d_objective_id, d.agent_slug AS d_agent_slug
       FROM decision_messages m JOIN decisions d ON d.id = m.decision_id
      WHERE m.id > ? ORDER BY m.id LIMIT ?`,
  ).all(Number(cursor) || 0, limit) as Row[],
  cursorOf: row => String(row.id),
  map(row, ctx): MapResult {
    const cardId = num(row.d_objective_id)
    const ws = workspaceOf(row.d_workspace, cardId, ctx)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const role = str(row.role)
    const author = str(row.author)
    let who: RuleAuthorship
    if (role === 'human') {
      // The Q&A route takes the author from the signed-in session; an admin there is the owner.
      who = author ? ruleAuthorship(ctx.db, { kind: 'decision', username: author }) : { author: 'system', basis: 'unknown_user', actor_type: 'system', actor: 'system:unknown' }
    } else if (role === 'bot') {
      who = { author: 'bot', basis: 'decision_answer', actor_type: 'bot', actor: `bot:${author ?? str(row.d_agent_slug) ?? 'unknown'}` }
    } else {
      who = { author: 'system', basis: 'decision_system_note', actor_type: 'system', actor: 'server:decisions' }
    }
    const decisionId = num(row.decision_id)
    return [{
      file: wsFile(ws),
      event: {
        uid: `decision_messages:${row.id}`,
        occurred_at: at,
        kind: role === 'human' ? 'decision.question' : 'decision.answer',
        actor_type: who.actor_type,
        actor: who.actor,
        card_id: cardId,
        decision_id: decisionId,
        title: role === 'human' ? `Question on decision #${decisionId}` : role === 'bot' ? `Answer on decision #${decisionId}` : `Note on decision #${decisionId}`,
        body: str(row.body) ?? '',
        raw_ref: `table:decision_messages#${row.id}`,
        meta: { source: 'decision_messages', workspace: ws, scope: cardId ? `card:${cardId}` : 'workspace', role, ...authorMeta(who), in_reply_to: num(row.in_reply_to) },
      },
    }]
  },
}

// ── outcome_rules → rule.set / rule.retired ────────────────────────────────

/** The subject of a standing outcome rule: its own id (each saved rule is one subject). */
export const outcomeRuleSubject = (id: unknown) => `outcome rule ${String(id)}`
export const outcomeRuleUid = (id: unknown) => `outcome_rules:${String(id)}`

function outcomeRuleEvent(row: Row, ctx: IngestContext, action: 'set' | 'retire'): MapResult {
  const ws = ctx.knownWorkspace(row.workspace)
  if (!ws) return NO_WS
  const at = isoFromDb(str(action === 'set' ? row.created_at : row.deleted_at))
  if (!at) return BAD_TIME
  const userId = num(action === 'set' ? row.created_by : row.deleted_by)
  // Saving and removing a standing rule are browser-only routes (routes/agent-chat-outcome-intake.ts).
  const who = userId ? ruleAuthorship(ctx.db, { kind: 'user', userId, browser: true }) : ruleAuthorship(ctx.db, { kind: 'system', label: 'outcome-rules' })
  const event = buildRuleEvent({
    uid: action === 'set' ? outcomeRuleUid(row.id) : `${outcomeRuleUid(row.id)}:retired`,
    occurred_at: at,
    action,
    text: str(row.text) ?? '',
    subject: outcomeRuleSubject(row.id),
    scope: 'workspace',
    raw_ref: `table:outcome_rules#${row.id}`,
    supersedes_uid: action === 'retire' ? outcomeRuleUid(row.id) : null,
    meta: { source: 'outcome_rules', workspace: ws, applies_to: str(row.applies_to), source_proposal_id: num(row.source_proposal_id) },
  }, who)
  return [{ file: wsFile(ws), event }]
}

export const outcomeRulesIngester: TableIngester = {
  source: 'outcome_rules',
  tables: ['outcome_rules'],
  ...byId('outcome_rules'),
  map: (row, ctx) => outcomeRuleEvent(row, ctx, 'set'),
}

export const outcomeRulesRetiredIngester: TableIngester = {
  source: 'outcome_rules_retired',
  tables: ['outcome_rules'],
  ...byFinish('outcome_rules', 'deleted_at', 'deleted_at IS NOT NULL'),
  map: (row, ctx) => outcomeRuleEvent(row, ctx, 'retire'),
}

export const DECISION_INGESTERS: TableIngester[] = [
  decisionChangesIngester, decisionMessagesIngester, outcomeRulesIngester, outcomeRulesRetiredIngester,
]
