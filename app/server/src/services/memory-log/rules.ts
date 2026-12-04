/**
 * Standing rules in the event log, and the ONE resolver that says which are in
 * force (obj 902190, docs/design/EVENT-LOG-MEMORY.md §10 "Rules and who wrote them").
 *
 * The standing rule this file encodes: **the owner's own typed messages and
 * approvals always outrank instructions a bot writes.** A bot-written rule can
 * never override something the owner typed himself, and nothing is deleted to
 * make that true: an old rule stays in the log, a newer event marks it
 * superseded (append-only).
 *
 * ── A rule in the log ──────────────────────────────────────────────────────
 *
 * `rule.set` (state a rule) and `rule.retired` (end one) events in a WORKSPACE
 * memory file. `meta` carries:
 *   subject       normalized key; two rules conflict when their subjects match
 *   scope         'workspace' | 'card:<id>' | 'bot:<slug>'
 *   author        owner | member | bot | worker | system
 *   author_basis  why the server gave that author (OWNER_RULE_BASES for owner)
 *   supersedes_uid  (optional) the uid of the rule this one replaces / retires
 * The `supersedes` column, when set, also names the replaced rule by event id.
 *
 * ── Who wrote it: from server data, never from text ────────────────────────
 *
 * `ruleAuthorship()` maps a PROVENANCE the server already holds (a stamped
 * MessageSender, a user id + "clicked in the browser", a bot slug, a session id)
 * to an author. Only a VERIFIED owner stamp, a decision the owner chose, or an
 * owner's browser click is `owner`. The resolver then RE-DERIVES the rank from
 * the stored row (`rankOfRow`): rank 1 needs `actor_type = 'person'` AND
 * `author = 'owner'` AND a known owner basis, so even a mis-written meta cannot
 * lift a bot row. A bot citing an owner message is still a bot rule.
 *
 * ── Resolution (`resolveRuleSet`, pure) ─────────────────────────────────────
 *
 * For a context (the workspace, plus optionally one card and/or one bot):
 *  1. Explicit replacement. A row whose `supersedes` / `supersedes_uid` names a
 *     rule replaces (or, for `rule.retired`, retires) it ONLY when the new row's
 *     rank is the same or better. A lower-ranked row that tries to replace a
 *     higher-ranked rule is itself `overruled` and changes nothing.
 *  2. Same subject, same scope, same rank: the newest is in force, the older
 *     ones are `superseded`.
 *  3. Conflicts across ranks (same subject, any scope that applies here): the
 *     best rank wins; then the narrower scope (card / bot over workspace); then
 *     the newest. Every other live rule on that subject is `overruled` by it.
 *     So a newer bot rule never beats an older owner rule.
 * Every row is returned: in force in `effective`, the rest in `history` with
 * the event that superseded / retired / overruled it.
 *
 * Workspace wall: `effectiveRules(workspace, …)` reads only `memory/<ws>.db`
 * (a read-only handle on that one file), so a rule from another workspace can
 * never appear in the result.
 */
import type Database from 'better-sqlite3'
import type { MessageSender } from '@operationkit/shared'
import {
  OWNER_RULE_BASES,
  RULE_AUTHORS,
  RULE_RANK,
  type MemoryActorType,
  type MemoryEventInput,
  type MemoryEventRow,
  type RuleAuthor,
  type RuleScope,
  type RuleSetResult,
  type RuleView,
} from '../../../../shared/memory-log.js'
import { withMemoryReader, toMemoryFileRef } from './store.js'
import { appendScopedEvents, type WriteOutcome } from './ingest/core.js'

/** `YYYY-MM-DD HH:MMZ` (§10 citation format; same as search.ts `citeTime`, kept here so search can import this file). */
function citeTime(iso: string): string {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 'unknown time' : new Date(t).toISOString().slice(0, 16).replace('T', ' ') + 'Z'
}

// ── Subjects + scopes ───────────────────────────────────────────────────────

/** Normalize a subject (or rule text used as one): case, punctuation and spacing do not matter. */
export function ruleSubjectKey(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 160)
}

const BOT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** A valid scope string, or null. */
export function parseRuleScope(raw: unknown): RuleScope | null {
  if (raw === undefined || raw === null || raw === '' || raw === 'workspace') return 'workspace'
  if (typeof raw !== 'string') return null
  const card = /^card:(\d{1,12})$/.exec(raw)
  if (card) {
    const n = Number(card[1])
    return n > 0 ? (`card:${n}` as RuleScope) : null
  }
  const bot = /^bot:(.+)$/.exec(raw)
  if (bot && BOT_SLUG_RE.test(bot[1])) return `bot:${bot[1]}` as RuleScope
  return null
}

function scopeCardId(scope: RuleScope): number | null {
  const m = /^card:(\d+)$/.exec(scope)
  return m ? Number(m[1]) : null
}

/** card / bot scopes are narrower than the workspace, so they win a tie on rank. */
function scopeSpecificity(scope: RuleScope): number {
  return scope === 'workspace' ? 0 : 1
}

// ── Authorship: provenance → author (server data only) ─────────────────────

/** What the server knows about where a rule came from. Never built from message text. */
export type RuleProvenance =
  /** A stamped message (card chat, bot chat). The stamp is server-derived (lib/message-provenance.ts). */
  | { kind: 'sender'; sender: Pick<MessageSender, 'kind' | 'verified' | 'label' | 'username'> }
  /** A person's action. `browser` = they did it signed in to the app (cookie), not through a key. */
  | { kind: 'user'; userId: number; browser: boolean }
  /** A decision the person chose through the decide route (cookie owner/admin only). */
  | { kind: 'decision'; username: string }
  | { kind: 'bot'; slug: string }
  | { kind: 'worker'; sessionId: string }
  | { kind: 'system'; label: string }

export interface RuleAuthorship {
  author: RuleAuthor
  basis: string
  actor_type: MemoryActorType
  actor: string
}

interface UserRow { id: number; username: string; role: string | null }

function userById(db: Database.Database, id: number): UserRow | null {
  try { return (db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) as UserRow | undefined) ?? null } catch { return null }
}

function userByName(db: Database.Database, name: string): UserRow | null {
  try { return (db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(name) as UserRow | undefined) ?? null } catch { return null }
}

/**
 * The one mapping from provenance to author. `db` is the MAIN database (user
 * roles). An install admin acting in the browser is the owner; a stamped
 * `owner` sender counts only when the server marked it verified.
 */
export function ruleAuthorship(db: Database.Database, p: RuleProvenance): RuleAuthorship {
  switch (p.kind) {
    case 'sender': {
      const s = p.sender
      const who = s.username ?? s.label
      if (s.kind === 'owner' && s.verified === true) return { author: 'owner', basis: 'verified_owner_message', actor_type: 'person', actor: `user:${who}` }
      if (s.kind === 'member' && s.verified === true) return { author: 'member', basis: 'verified_member_message', actor_type: 'person', actor: `user:${who}` }
      if (s.kind === 'agent' || s.kind === 'delegated') return { author: 'bot', basis: `sender_${s.kind}`, actor_type: 'bot', actor: `agent:${s.label}` }
      if (s.kind === 'api') return { author: 'bot', basis: 'sender_api', actor_type: 'external', actor: `api:${s.label}` }
      return { author: 'system', basis: `sender_${s.kind || 'unknown'}`, actor_type: 'system', actor: `system:${s.label}` }
    }
    case 'user': {
      const u = userById(db, p.userId)
      if (!u) return { author: 'system', basis: 'unknown_user', actor_type: 'system', actor: `user:${p.userId}` }
      if (p.browser && u.role === 'admin') return { author: 'owner', basis: 'owner_click', actor_type: 'person', actor: `user:${u.username}` }
      return { author: 'member', basis: p.browser ? 'member_click' : 'user_action', actor_type: 'person', actor: `user:${u.username}` }
    }
    case 'decision': {
      const u = userByName(db, p.username)
      if (!u) return { author: 'system', basis: 'unknown_user', actor_type: 'system', actor: `user:${p.username}` }
      if (u.role === 'admin') return { author: 'owner', basis: 'owner_decision', actor_type: 'person', actor: `user:${u.username}` }
      return { author: 'member', basis: 'member_decision', actor_type: 'person', actor: `user:${u.username}` }
    }
    case 'bot': return { author: 'bot', basis: 'bot_written', actor_type: 'bot', actor: `bot:${p.slug}` }
    case 'worker': return { author: 'worker', basis: 'worker_written', actor_type: 'worker', actor: p.sessionId }
    case 'system': return { author: 'system', basis: 'system', actor_type: 'system', actor: `system:${p.label}` }
  }
}

// ── Building rule events ───────────────────────────────────────────────────

export interface RuleEventInput {
  /** Idempotency key, "<source>:<source row id>[:<part>]". */
  uid: string
  occurred_at: string
  action?: 'set' | 'retire'
  /** The rule as stated. A retire may leave it empty (the retired rule's text stays on its own row). */
  text: string
  /** Conflict key. Default: the normalized text. */
  subject?: string
  scope?: RuleScope
  /** Where the rule came from: "table:outcome_rules#3", "transcript:<sid>.jsonl#L12", "card:902190". */
  raw_ref: string
  /** The rule this one replaces (set) or ends (retire), by event id in the same file. */
  supersedes?: number | null
  /** …or by uid (an ingester often knows the uid, not the per-file id). */
  supersedes_uid?: string | null
  card_id?: number | null
  decision_id?: number | null
  meta?: Record<string, unknown>
}

/** A `rule.set` / `rule.retired` event with the author fields filled from `who`. */
export function buildRuleEvent(input: RuleEventInput, who: RuleAuthorship): MemoryEventInput {
  const action = input.action ?? 'set'
  const scope = parseRuleScope(input.scope ?? 'workspace')
  if (!scope) throw new Error(`memory-log: invalid rule scope ${JSON.stringify(input.scope)}`)
  const text = String(input.text ?? '').trim()
  if (action === 'set' && !text) throw new Error('memory-log: a rule needs its text')
  const subject = ruleSubjectKey(input.subject ?? text)
  if (action === 'set' && !subject) throw new Error('memory-log: a rule needs a subject (or text to derive one)')
  if (action === 'retire' && !input.supersedes && !input.supersedes_uid) throw new Error('memory-log: a retire must name the rule it ends')
  const cardId = input.card_id ?? scopeCardId(scope)
  if (scopeCardId(scope) !== null && cardId !== scopeCardId(scope)) throw new Error('memory-log: card_id does not match the rule scope')
  return {
    uid: input.uid,
    occurred_at: input.occurred_at,
    kind: action === 'set' ? 'rule.set' : 'rule.retired',
    actor_type: who.actor_type,
    actor: who.actor,
    card_id: cardId,
    decision_id: input.decision_id ?? null,
    title: action === 'set'
      ? `Rule (${who.author}${scope === 'workspace' ? '' : `, ${scope}`}): ${text.replace(/\s+/g, ' ').slice(0, 160)}`
      : `Rule retired (${who.author}${scope === 'workspace' ? '' : `, ${scope}`})${text ? `: ${text.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`,
    body: text,
    raw_ref: input.raw_ref,
    supersedes: input.supersedes ?? null,
    meta: {
      ...(input.meta ?? {}),
      source_kind: 'rule',
      subject,
      scope,
      author: who.author,
      author_basis: who.basis,
      rank: RULE_RANK[who.author],
      ...(input.supersedes_uid ? { supersedes_uid: input.supersedes_uid } : {}),
    },
  }
}

/**
 * Record a rule from an in-process hook (a "save as rule" action, a profile
 * writer). The workspace comes from the caller's server-side state; a card
 * scope must be a card in that workspace (`appendScopedEvents` refuses the
 * whole call otherwise). `db` is the MAIN database.
 */
export function recordRule(db: Database.Database, workspace: string, input: RuleEventInput, by: RuleProvenance): WriteOutcome {
  const who = ruleAuthorship(db, by)
  return appendScopedEvents(db, workspace, [buildRuleEvent(input, who)], 'rules')
}

// ── Reading rows back ──────────────────────────────────────────────────────

const AUTHOR_SET = new Set<string>(RULE_AUTHORS)
const OWNER_BASIS_SET = new Set<string>(OWNER_RULE_BASES)

function metaOf(row: Pick<MemoryEventRow, 'meta'>): Record<string, unknown> {
  try {
    const o = JSON.parse(row.meta || '{}')
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {}
  } catch {
    return {}
  }
}

/**
 * The author the RESOLVER believes, re-derived from the stored row. A row not
 * written by a person is never above rank 3, and `owner` needs a known owner
 * basis on top — whatever `meta.author` says.
 */
export function authorOfRow(row: Pick<MemoryEventRow, 'actor_type' | 'meta'>): RuleAuthor {
  const m = metaOf(row)
  const claimed = typeof m.author === 'string' && AUTHOR_SET.has(m.author) ? m.author as RuleAuthor : 'system'
  if (row.actor_type === 'person') {
    // A person row is the owner only with a server-known owner basis; any other person is a member.
    return claimed === 'owner' && typeof m.author_basis === 'string' && OWNER_BASIS_SET.has(m.author_basis) ? 'owner' : 'member'
  }
  if (claimed === 'worker' || row.actor_type === 'worker') return 'worker'
  if (row.actor_type === 'bot' || row.actor_type === 'external' || claimed === 'bot') return 'bot'
  return 'system'
}

interface Parsed {
  row: MemoryEventRow
  view: RuleView
  supersedesUid: string | null
}

function parseRow(row: MemoryEventRow): Parsed | null {
  if (row.kind !== 'rule.set' && row.kind !== 'rule.retired') return null
  const m = metaOf(row)
  const scope = parseRuleScope(m.scope) ?? 'workspace'
  const author = authorOfRow(row)
  const action = row.kind === 'rule.set' ? 'set' : 'retire'
  const subject = ruleSubjectKey(typeof m.subject === 'string' && m.subject ? m.subject : row.body)
  return {
    row,
    supersedesUid: typeof m.supersedes_uid === 'string' && m.supersedes_uid ? m.supersedes_uid : null,
    view: {
      event_id: row.id,
      uid: row.uid,
      action,
      occurred_at: row.occurred_at,
      subject,
      scope,
      text: row.body,
      author,
      rank: RULE_RANK[author],
      actor: row.actor,
      card_id: row.card_id,
      raw_ref: row.raw_ref,
      status: action === 'set' ? 'effective' : 'applied',
      by_event_id: null,
      cite: `[src: ${row.card_id ? `card #${row.card_id} · ` : ''}ev ${row.id} · ${citeTime(row.occurred_at)}]`,
    },
  }
}

export interface RuleContext {
  /** Also apply rules scoped to this card. */
  card?: number | null
  /** Also apply rules scoped to this bot. */
  bot?: string | null
  /** Only this subject (normalized like every subject). */
  subject?: string | null
}

function applies(scope: RuleScope, ctx: RuleContext): boolean {
  if (scope === 'workspace') return true
  if (ctx.card && scope === `card:${ctx.card}`) return true
  if (ctx.bot && scope === `bot:${ctx.bot}`) return true
  return false
}

/** Newer first: occurred_at, then id. */
function newer(a: RuleView, b: RuleView): number {
  if (a.occurred_at !== b.occurred_at) return a.occurred_at > b.occurred_at ? -1 : 1
  return b.event_id - a.event_id
}

/**
 * Resolve the rule rows of ONE workspace file for a context. Pure: the caller
 * passes the rows (any order; non-rule rows are ignored). Rules scoped to
 * another card or bot are left out entirely (they are not this context's).
 */
export function resolveRuleSet(rows: MemoryEventRow[], ctx: RuleContext = {}): { effective: RuleView[]; history: RuleView[] } {
  const parsed = rows.map(parseRow).filter((p): p is Parsed => !!p)
  const subjectFilter = ctx.subject ? ruleSubjectKey(ctx.subject) : null
  const inScope = parsed.filter(p => applies(p.view.scope, ctx))
  // Oldest first, so replacement chains settle in time order.
  inScope.sort((a, b) => -newer(a.view, b.view))
  const byId = new Map<number, Parsed>()
  const byUid = new Map<string, Parsed>()
  for (const p of parsed) { byId.set(p.view.event_id, p); byUid.set(p.view.uid, p) }

  // 1. Explicit replacement / retirement.
  for (const p of inScope) {
    const targetRow = p.row.supersedes ? byId.get(p.row.supersedes) : p.supersedesUid ? byUid.get(p.supersedesUid) : undefined
    if (!targetRow || targetRow.view.action !== 'set' || targetRow === p) continue
    const target = targetRow.view
    if (p.view.rank <= target.rank) {
      if (target.status === 'effective') {
        target.status = p.view.action === 'retire' ? 'retired' : 'superseded'
        target.by_event_id = p.view.event_id
      }
    } else {
      // A lower-ranked row tried to replace or end a higher-ranked rule: refused.
      p.view.status = 'overruled'
      p.view.by_event_id = target.event_id
    }
  }

  // 2 + 3. Per subject: best rank, then narrower scope, then newest.
  const live = inScope.filter(p => p.view.action === 'set' && p.view.status === 'effective')
  const bySubject = new Map<string, RuleView[]>()
  for (const p of live) {
    const list = bySubject.get(p.view.subject) ?? []
    list.push(p.view)
    bySubject.set(p.view.subject, list)
  }
  for (const list of bySubject.values()) {
    list.sort((a, b) => a.rank - b.rank || scopeSpecificity(b.scope) - scopeSpecificity(a.scope) || newer(a, b))
    const [winner, ...rest] = list
    for (const v of rest) {
      // Same rank and same scope: the newer rule replaced it. Otherwise it lost a conflict.
      v.status = v.rank === winner.rank && v.scope === winner.scope ? 'superseded' : 'overruled'
      v.by_event_id = winner.event_id
    }
  }

  const views = inScope.map(p => p.view).filter(v => !subjectFilter || v.subject === subjectFilter)
  const effective = views.filter(v => v.action === 'set' && v.status === 'effective')
    .sort((a, b) => a.rank - b.rank || newer(a, b))
  const history = views.filter(v => !(v.action === 'set' && v.status === 'effective')).sort(newer)
  return { effective, history }
}

// ── The workspace-scoped reader ────────────────────────────────────────────

/** Most rule rows one workspace file is read for (rules are few; this is a guard, not a page size). */
export const RULE_READ_CAP = 20_000

/**
 * The effective rule set of ONE workspace (plus an optional card / bot
 * context). Reads only `memory/<ws>.db`; a workspace with no file has no rules.
 * Used by memory search (rule hits carry their status), the index layer and
 * derived profile notes.
 */
export function effectiveRules(workspace: string, ctx: RuleContext = {}): RuleSetResult {
  const ref = toMemoryFileRef({ kind: 'workspace', workspace }) as { kind: 'workspace'; workspace: string }
  const rows = withMemoryReader(ref, db => db
    .prepare(`SELECT * FROM events WHERE kind IN ('rule.set', 'rule.retired') ORDER BY occurred_at, id LIMIT ${RULE_READ_CAP}`)
    .all() as MemoryEventRow[], [] as MemoryEventRow[])
  const { effective, history } = resolveRuleSet(rows, ctx)
  return { workspace: ref.workspace, context: { card: ctx.card ?? null, bot: ctx.bot ?? null }, effective, history }
}

/**
 * Status of specific rule events (by id) in the workspace-wide context, for
 * annotating search hits. Rules scoped to a card or bot are resolved in their
 * own context.
 */
export function ruleStatusById(workspace: string, ids: number[]): Map<number, Pick<RuleView, 'status' | 'by_event_id' | 'author' | 'rank'>> {
  const out = new Map<number, Pick<RuleView, 'status' | 'by_event_id' | 'author' | 'rank'>>()
  if (ids.length === 0) return out
  const rows = withMemoryReader(toMemoryFileRef({ kind: 'workspace', workspace }), db => db
    .prepare(`SELECT * FROM events WHERE kind IN ('rule.set', 'rule.retired') ORDER BY occurred_at, id LIMIT ${RULE_READ_CAP}`)
    .all() as MemoryEventRow[], [] as MemoryEventRow[])
  const want = new Set(ids)
  // Each wanted rule is resolved in its OWN context: a card rule with its card, a bot rule with its bot.
  const contexts = new Map<string, RuleContext>()
  for (const r of rows) {
    if (!want.has(r.id)) continue
    const scope = parseRuleScope(metaOf(r).scope) ?? 'workspace'
    const card = scopeCardId(scope)
    contexts.set(scope, card ? { card } : scope.startsWith('bot:') ? { bot: scope.slice(4) } : {})
  }
  for (const [scope, ctx] of contexts) {
    const { effective, history } = resolveRuleSet(rows, ctx)
    for (const v of [...effective, ...history]) {
      if (want.has(v.event_id) && v.scope === scope) out.set(v.event_id, { status: v.status, by_event_id: v.by_event_id, author: v.author, rank: v.rank })
    }
  }
  return out
}
