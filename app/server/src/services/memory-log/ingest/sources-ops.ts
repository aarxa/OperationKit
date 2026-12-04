/**
 * Approval / audit, run, outcome and setting ingesters (obj 902181,
 * EVENT-LOG-MEMORY.md §5 "audits", "runs", plus PR/CI/deploy outcomes and
 * `setting.changed`).
 *
 * Secrets: only NAMES ever reach the log (the audit tables never hold values).
 * Install-wide rows (a global secret, an install setting, an install deploy)
 * have no single workspace; they fan out to every live workspace file, one row
 * each (uid `<source>:<id>:<ws>`), because each workspace's history is affected.
 */
import type { MemoryEventKind } from '../../../../../shared/memory-log.js'
import { MEMORY_TOOL_RESULT_TAIL } from '../../../../../shared/memory-log.js'
import {
  actorTypeOf,
  isoFromDb,
  parseJson,
  wsFile,
  type IngestContext,
  type Routed,
} from './core.js'
import { byFinish, byId, type MapResult, type Row, type TableIngester } from './driver.js'
import { workspaceFor } from './sources-board.js'

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : v == null ? null : String(v))
const NO_WS = { skip: 'no_workspace' } as const
const BAD_TIME = { skip: 'bad_time' } as const

/** Head + tail, like a stored tool result, so a run's final lines survive. */
export function headTail(text: string | null, max = 8_000): string {
  const t = text ?? ''
  if (t.length <= max) return t
  const tail = t.slice(-MEMORY_TOOL_RESULT_TAIL)
  return `${t.slice(0, max - MEMORY_TOOL_RESULT_TAIL - 40)}\n…[${t.length - max} chars cut]…\n${tail}`
}

/** One event per target workspace (a single one, or every live workspace for an install-wide row). */
function fanOut(base: Omit<Routed['event'], 'uid'> & { uid: string }, targets: string[]): Routed[] {
  if (targets.length === 1) return [{ file: wsFile(targets[0]), event: { ...base, meta: { ...(base.meta ?? {}), workspace: targets[0] } } }]
  return targets.map(ws => ({
    file: wsFile(ws),
    event: { ...base, uid: `${base.uid}:${ws}`, meta: { ...(base.meta ?? {}), workspace: ws, install_wide: true } },
  }))
}

// ── Approvals and access audits ────────────────────────────────────────────

const DELEGATION_KINDS: Record<string, MemoryEventKind> = {
  grant_created: 'approval.grant_created',
  grant_revoked: 'approval.grant_revoked',
  approval_used: 'approval.used',
  approval_denied: 'approval.denied',
}

export const delegationAuditIngester: TableIngester = {
  source: 'delegation_audit',
  tables: ['delegation_audit'],
  ...byId('delegation_audit'),
  map(row, ctx): MapResult {
    const kind = DELEGATION_KINDS[String(row.event)]
    if (!kind) return { skip: 'unknown_event' }
    const ws = workspaceFor(row.workspace, row.objective_id, ctx)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const label = str(row.agent_key_label)
    const actor = str(row.actor) ?? (label ? (/^[a-z_]+:/i.test(label) ? label : `agent_key:${row.agent_key_id ?? ''}:${label}`) : null) ?? (row.bot_name ? `bot:${row.bot_name}` : 'system')
    const action = str(row.action)
    const reason = str(row.reason)
    return fanOut({
      uid: `delegation_audit:${row.id}`,
      occurred_at: at,
      kind,
      actor_type: actorTypeOf(actor, ctx),
      actor,
      card_id: num(row.objective_id),
      title: `${String(row.event).replace('_', ' ')}${action ? `: ${action}` : ''}${row.bot_name ? ` (bot ${row.bot_name})` : ''}${row.objective_id ? ` on #${row.objective_id}` : ''}`,
      body: str(row.message_excerpt) ?? '',
      raw_ref: `table:delegation_audit#${row.id}`,
      meta: { source: 'delegation_audit', grant_id: row.grant_id ?? null, action, bot: str(row.bot_name), agent_key_label: label, ...(reason ? { reason } : {}) },
    }, [ws])
  },
}

export const fullAutoAuditIngester: TableIngester = {
  source: 'full_auto_audit',
  tables: ['full_auto_audit'],
  ...byId('full_auto_audit'),
  map(row, ctx): MapResult {
    const ws = ctx.knownWorkspace(row.workspace)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const actor = str(row.actor) ?? (num(row.user_id) ? `user:${row.user_id}` : 'system')
    return fanOut({
      uid: `full_auto_audit:${row.id}`,
      occurred_at: at,
      kind: 'full_auto.changed',
      actor_type: actorTypeOf(actor, ctx),
      actor,
      title: `Full Auto ${row.enabled ? 'on' : 'off'} for bot ${String(row.slug)} (was ${row.previous ? 'on' : 'off'}, via ${String(row.via)})`,
      raw_ref: `table:full_auto_audit#${row.id}`,
      meta: { source: 'full_auto_audit', bot: str(row.slug), enabled: !!row.enabled, previous: !!row.previous, via: str(row.via), user_id: row.user_id ?? null },
    }, [ws])
  },
}

export const devOpsAuditIngester: TableIngester = {
  source: 'dev_ops_audit',
  tables: ['dev_ops_audit'],
  ...byId('dev_ops_audit'),
  map(row, ctx): MapResult {
    // Dev operator actions on a card go to that card's workspace. An action with no
    // card (a host deploy, a Cloudflare change) is install-wide.
    const cardWs = ctx.cardWorkspace(num(row.objective_id))
    const targets = cardWs ? [cardWs] : ctx.workspaces()
    if (!targets.length) return NO_WS
    const at = isoFromDb(str(row.at))
    if (!at) return BAD_TIME
    const actor = `bot:${String(row.bot_slug)}`
    return fanOut({
      uid: `dev_ops_audit:${row.id}`,
      occurred_at: at,
      kind: 'dev_ops.action',
      actor_type: 'bot',
      actor,
      card_id: num(row.objective_id),
      title: `${String(row.bot_slug)} ${String(row.action)}${row.target ? ` ${String(row.target)}` : ''}: ${String(row.outcome)}${row.code ? ` (${String(row.code)})` : ''}`,
      body: str(row.detail) ?? '',
      raw_ref: `table:dev_ops_audit#${row.id}`,
      meta: { source: 'dev_ops_audit', action: str(row.action), target: str(row.target), outcome: str(row.outcome), code: str(row.code), for_user: str(row.username), for_user_id: row.user_id ?? null },
    }, targets)
  },
}

function fullAccessRow(source: string) {
  return (row: Row, ctx: IngestContext): MapResult => {
    const ws = workspaceFor(row.workspace, row.objective_id, ctx)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const actor = str(row.actor) ?? (num(row.actor_user_id) ? `user:${row.actor_user_id}` : `bot:${String(row.slug)}`)
    const ability = str(row.ability)
    return fanOut({
      uid: `${source}:${row.id}`,
      occurred_at: at,
      kind: 'full_access.changed',
      actor_type: actorTypeOf(actor, ctx),
      actor,
      card_id: num(row.objective_id),
      title: `Full access ${String(row.event).replace(/_/g, ' ')} for bot ${String(row.slug)}${ability ? `: ${ability}` : ''}`,
      body: str(row.detail) ?? '',
      raw_ref: `table:${source}#${row.id}`,
      meta: { source, event: str(row.event), bot: str(row.slug), ability, enabled: row.enabled ?? null, expires_at: str(row.expires_at), exclusion: str(row.exclusion) },
    }, [ws])
  }
}

export const fullAccessAuditIngester: TableIngester = {
  source: 'agent_chat_bot_full_access_audit',
  tables: ['agent_chat_bot_full_access_audit'],
  ...byId('agent_chat_bot_full_access_audit'),
  map: fullAccessRow('agent_chat_bot_full_access_audit'),
}

export const sandboxAuditIngester: TableIngester = {
  source: 'agent_chat_sandbox_audit',
  tables: ['agent_chat_sandbox_audit'],
  ...byId('agent_chat_sandbox_audit'),
  map: fullAccessRow('agent_chat_sandbox_audit'),
}

export const sessionCommandAuditIngester: TableIngester = {
  source: 'session_command_audit',
  tables: ['session_command_audit'],
  ...byId('session_command_audit'),
  map(row, ctx): MapResult {
    // The workspace the PERSON named. A refused cross-workspace attempt is recorded
    // there, never in the target's file.
    const ws = ctx.knownWorkspace(row.workspace)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const actor = num(row.user_id) ? `user:${row.user_id}` : `${String(row.auth_via)}:unknown`
    const key = str(row.session_key) ?? ''
    const card = /^card:(\d+)$/.exec(key)
    const reason = str(row.reason)
    return fanOut({
      uid: `session_command_audit:${row.id}`,
      occurred_at: at,
      kind: 'session_command',
      actor_type: num(row.user_id) ? 'person' : 'external',
      actor,
      card_id: card && ctx.cardWorkspace(Number(card[1])) === ws ? Number(card[1]) : null,
      title: `Command to ${key || 'a session'}: ${String(row.outcome)}${reason ? ` (${reason})` : ''}`,
      raw_ref: `table:session_command_audit#${row.id}`,
      meta: { source: 'session_command_audit', outcome: str(row.outcome), session_key: key, auth_via: str(row.auth_via), detail: str(row.detail), text_chars: row.text_chars ?? 0, ...(reason ? { reason } : {}) },
    }, [ws])
  },
}

/** Secret NAME changes only (never `inject` / `read` / `use`, which happen on every spawn). */
const SECRET_CHANGE_ACTIONS = new Set(['create', 'update', 'delete', 'rollback', 'rotate'])

export const secretAccessIngester: TableIngester = {
  source: 'secret_access_log',
  tables: ['secret_access_log'],
  ...byId('secret_access_log', { where: `action IN ('create','update','delete','rollback','rotate')` }),
  map(row, ctx): MapResult {
    if (!SECRET_CHANGE_ACTIONS.has(String(row.action))) return { skip: 'not_a_change' }
    const scope = String(row.scope ?? '')
    const m = /^(?:workspace|workspace_user):([^:]+)/.exec(scope)
    const targets = m ? (ctx.knownWorkspace(m[1]) ? [m[1]] : []) : scope === 'global' ? ctx.workspaces() : []
    if (!targets.length) return NO_WS
    const at = isoFromDb(str(row.at))
    if (!at) return BAD_TIME
    const actor = num(row.actor_user_id) ? `user:${row.actor_user_id}` : `system:${str(row.source) ?? 'secrets'}`
    const scopeKind = scope.split(':')[0] || 'unknown'
    return fanOut({
      uid: `secret_access_log:${row.id}`,
      occurred_at: at,
      kind: 'secret.filled',
      actor_type: actorTypeOf(actor, ctx),
      actor,
      title: `Secret ${String(row.key)} ${String(row.action)} (${scopeKind} scope)`,
      raw_ref: `table:secret_access_log#${row.id}`,
      // Name and scope kind only. No value, no hash, no length.
      meta: { source: 'secret_access_log', name: str(row.key), action: str(row.action), scope: scopeKind, via: str(row.source) },
    }, targets)
  },
}

// ── Runs ────────────────────────────────────────────────────────────────────

function routineWorkspace(row: Row, ctx: IngestContext): string | null {
  const byCard = ctx.cardWorkspace(num(row.objective_id))
  if (byCard) return byCard
  if (num(row.flow_run_id)) {
    const f = ctx.db.prepare('SELECT workspace FROM flow_runs WHERE id = ?').get(row.flow_run_id) as { workspace: string } | undefined
    if (ctx.knownWorkspace(f?.workspace)) return f!.workspace
  }
  const r = ctx.db.prepare('SELECT objective_template FROM routines WHERE id = ?').get(row.routine_id) as { objective_template: string } | undefined
  return ctx.knownWorkspace(parseJson(r?.objective_template).workspace)
}

export const routineRunsIngester: TableIngester = {
  source: 'routine_runs',
  tables: ['routine_runs', 'routines'],
  ...byFinish('routine_runs', 'COALESCE(ended_at, started_at)', `status <> 'running'`),
  map(row, ctx): MapResult {
    const ws = routineWorkspace(row, ctx)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.ended_at) ?? str(row.started_at))
    if (!at) return BAD_TIME
    const name = (ctx.db.prepare('SELECT name FROM routines WHERE id = ?').get(row.routine_id) as { name: string } | undefined)?.name ?? `routine ${String(row.routine_id)}`
    const reason = str(row.reason)
    const actor = row.source === 'cron' ? 'routine-scheduler' : `system:routine-${String(row.source)}`
    return fanOut({
      uid: `routine_runs:${row.id}`,
      occurred_at: at,
      kind: 'routine.run',
      actor_type: 'system',
      actor,
      card_id: num(row.objective_id),
      title: `Routine ${name}: ${String(row.status)}${reason ? ` (${reason})` : ''}`,
      body: headTail(str(row.output)),
      raw_ref: `table:routine_runs#${row.id}`,
      meta: {
        source: 'routine_runs', routine_id: row.routine_id, routine: name, status: str(row.status), trigger: str(row.source), run_kind: str(row.kind),
        exit_code: row.exit_code ?? null, duration_ms: row.duration_ms ?? null, flow_run_id: row.flow_run_id ?? null, ...(reason ? { reason } : {}),
      },
    }, [ws])
  },
}

export const flowRunsIngester: TableIngester = {
  source: 'flow_runs',
  tables: ['flow_runs'],
  ...byFinish('flow_runs', 'ended_at', `status IN ('succeeded','failed','cancelled')`),
  map(row, ctx): MapResult {
    const ws = ctx.knownWorkspace(row.workspace)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.ended_at))
    if (!at) return BAD_TIME
    const err = parseJson(row.error_json)
    return fanOut({
      uid: `flow_runs:${row.id}`,
      occurred_at: at,
      kind: 'flow.run',
      actor_type: 'system',
      actor: 'flow-engine',
      card_id: num(row.objective_id),
      title: `Workflow ${String(row.flow_id)} v${String(row.version)} ${String(row.mode)} run: ${String(row.status)}${row.goal_met === 1 ? ', goal met' : row.goal_met === 0 ? ', goal NOT met' : ''}`,
      body: headTail(str(row.error_json) ?? str(row.output_json)),
      raw_ref: `table:flow_runs#${row.id}`,
      meta: { source: 'flow_runs', flow_id: row.flow_id, version: row.version, mode: str(row.mode), status: str(row.status), goal_met: row.goal_met ?? null, spent_usd: row.spent_usd ?? 0, error_type: typeof err.type === 'string' ? err.type : null, parent_run_id: row.parent_run_id ?? null },
    }, [ws])
  },
}

// ── PR / CI / deploy outcomes ──────────────────────────────────────────────

export const ciChecksIngester: TableIngester = {
  source: 'external_check_remediations',
  tables: ['external_check_remediations'],
  ...byId('external_check_remediations'),
  map(row, ctx): MapResult {
    const cardId = num(row.objective_id)
    const ws = ctx.cardWorkspace(cardId)
    if (!ws) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    return fanOut({
      uid: `external_check_remediations:${row.id}`,
      occurred_at: at,
      kind: 'ci.check',
      actor_type: 'external',
      actor: `github:${String(row.repo)}`,
      card_id: cardId,
      title: `CI check ${String(row.check_name)} failed on ${String(row.repo)}#${String(row.pr_number)} (attempt ${String(row.attempt)}${row.escalated ? ', escalated' : ''})`,
      raw_ref: `table:external_check_remediations#${row.id}`,
      meta: { source: 'external_check_remediations', conclusion: 'failure', repo: str(row.repo), pr_number: row.pr_number, check_name: str(row.check_name), head_sha: str(row.head_sha), attempt: row.attempt, escalated: !!row.escalated },
    }, [ws])
  },
}

function prsOf(json: unknown): Array<Record<string, unknown>> {
  try {
    const v = JSON.parse(String(json ?? '[]'))
    return Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []
  } catch {
    return []
  }
}

export const chatDeploysIngester: TableIngester = {
  source: 'chat_deploys',
  tables: ['chat_deploys'],
  ...byFinish('chat_deploys', 'COALESCE(finished_at, created_at)', `outcome <> 'started'`),
  map(row, ctx): MapResult {
    const ws = ctx.knownWorkspace(row.workspace)
    const targets = ws ? [ws] : ctx.workspaces()
    if (!targets.length) return NO_WS
    const at = isoFromDb(str(row.finished_at) ?? str(row.created_at))
    if (!at) return BAD_TIME
    const prs = prsOf(row.prs_json)
    const reason = str(row.reason)
    return fanOut({
      uid: `chat_deploys:${row.id}`,
      occurred_at: at,
      kind: 'deploy.result',
      actor_type: 'bot',
      actor: `bot:${String(row.agent_slug)}`,
      title: `Deploy ${String(row.outcome)}${row.to_commit ? ` → ${String(row.to_commit).slice(0, 12)}` : ''}${prs.length ? ` (${prs.length} PR${prs.length === 1 ? '' : 's'})` : ''}`,
      body: str(row.detail) ?? '',
      raw_ref: `table:chat_deploys#${row.id}`,
      meta: {
        source: 'chat_deploys', outcome: str(row.outcome), mode: str(row.mode), from_commit: str(row.from_commit), to_commit: str(row.to_commit),
        prs, asked_by_user_id: row.user_id ?? null, asked_by: str(row.username), source_message_id: row.message_id ?? null, ...(reason ? { reason } : {}),
      },
    }, targets)
  },
}

export const devOpsDeploysIngester: TableIngester = {
  source: 'dev_ops_deploys',
  tables: ['dev_ops_deploys'],
  ...byFinish('dev_ops_deploys', 'finished_at', `status <> 'started'`),
  map(row, ctx): MapResult {
    // A host update.sh deploy is install-wide.
    const targets = ctx.workspaces()
    if (!targets.length) return NO_WS
    const at = isoFromDb(str(row.finished_at))
    if (!at) return BAD_TIME
    return fanOut({
      uid: `dev_ops_deploys:${row.id}`,
      occurred_at: at,
      kind: 'deploy.result',
      actor_type: 'bot',
      actor: `bot:${String(row.bot_slug)}`,
      title: `Install deploy ${String(row.status)}${row.to_sha ? ` → ${String(row.to_sha).slice(0, 12)}` : ''}${row.from_sha && row.from_sha === row.to_sha ? ' (nothing changed)' : ''}`,
      body: str(row.detail) ?? '',
      raw_ref: `table:dev_ops_deploys#${row.id}`,
      meta: { source: 'dev_ops_deploys', outcome: str(row.status), step: str(row.step), from_commit: str(row.from_sha), to_commit: str(row.to_sha), asked_by_user_id: row.user_id ?? null, asked_by: str(row.username) },
    }, targets)
  },
}

// ── setting.changed ─────────────────────────────────────────────────────────

export const settingChangesIngester: TableIngester = {
  source: 'setting_changes',
  tables: ['setting_changes'],
  ...byId('setting_changes'),
  map(row, ctx): MapResult {
    const ws = ctx.knownWorkspace(row.workspace)
    const targets = ws ? [ws] : ctx.workspaces()
    if (!targets.length) return NO_WS
    const at = isoFromDb(str(row.created_at))
    if (!at) return BAD_TIME
    const actor = str(row.actor) ?? 'system'
    const reason = str(row.reason)
    return fanOut({
      uid: `setting_changes:${row.id}`,
      occurred_at: at,
      kind: 'setting.changed',
      actor_type: actorTypeOf(actor, ctx),
      actor,
      title: `Setting ${String(row.key)}: ${str(row.old_value) ?? '(unset)'} → ${str(row.new_value) ?? '(unset)'}`,
      body: reason ?? '',
      raw_ref: `table:setting_changes#${row.id}`,
      meta: { source: 'setting_changes', key: str(row.key), old: str(row.old_value), new: str(row.new_value), via: str(row.via), actor_user_id: row.actor_user_id ?? null, ...(reason ? { reason } : {}) },
    }, targets)
  },
}

export const OPS_INGESTERS: TableIngester[] = [
  delegationAuditIngester, fullAutoAuditIngester, devOpsAuditIngester, fullAccessAuditIngester, sandboxAuditIngester,
  sessionCommandAuditIngester, secretAccessIngester, routineRunsIngester, flowRunsIngester, ciChecksIngester,
  chatDeploysIngester, devOpsDeploysIngester, settingChangesIngester,
]
