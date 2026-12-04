/**
 * Event-log memory: the shared contract (obj 902180, docs/design/EVENT-LOG-MEMORY.md §4).
 *
 * The permanent, append-only event log is the source of truth for bot memory.
 * This file holds what every writer and reader agrees on:
 *   - MEMORY_EVENT_KINDS: the fixed list of event kinds. A new kind is added
 *     HERE, never invented by a writer (appendEvents refuses unknown kinds).
 *   - the three kinds of memory file and which kinds may go into each;
 *   - the input shapes for appendEvents / appendCall (NormalizedCall, §6).
 *
 * No server code here: the store lives in server/src/services/memory-log/.
 */

// ── Kinds (§4 "Kinds") ──────────────────────────────────────────────────────

/** activity_log.event_type values (CHECK list in db/schema/session.ts). */
export const ACTIVITY_EVENT_TYPES = [
  'session_start', 'session_end', 'progress', 'decision', 'blocker', 'file_change', 'milestone', 'error',
] as const

export const MEMORY_EVENT_KIND_GROUPS = {
  card: [
    'card.created', 'card.status', 'card.verdict', 'card.pr', 'card.blocked', 'card.needs_secret',
    'card.deleted', 'card.audit', 'card.moved',
  ],
  session: [
    'session.start', 'session.end', 'session.prompt', 'session.assistant', 'session.tool_call',
    'session.tool_result', 'session.followup', 'session.warning', 'session.chain_reset',
  ],
  activity: ACTIVITY_EVENT_TYPES.map(t => `activity.${t}` as const),
  chat: [
    'chat.user', 'chat.assistant', 'chat.tool', 'chat.error', 'chat.undone', 'chat.cleared',
    'bot.message', 'bot.reply', 'bot.card_wake', 'bot.followup',
  ],
  decision: [
    'decision.raised', 'decision.question', 'decision.answer', 'decision.decided', 'decision.applied',
    'decision.withdrawn',
  ],
  approval: [
    'approval.grant_created', 'approval.grant_revoked', 'approval.used', 'approval.denied',
    'full_auto.changed', 'full_access.changed', 'dev_ops.action', 'session_command',
    'secret.captured', 'secret.requested', 'secret.filled', 'secret.rotation_flagged',
  ],
  run: ['routine.run', 'flow.run', 'flow.step'],
  /** PR / CI / deploy outcomes beyond `card.pr` (obj 902181): a failing check on a card's PR, a deploy's end state. */
  outcome: ['ci.check', 'deploy.result'],
  call: ['call.recorded', 'call.linked'],
  /**
   * Standing rules (obj 902190, §10 "Rules and who wrote them"). `rule.set` states a rule;
   * `rule.retired` ends one (its `supersedes` / `meta.supersedes_uid` names the rule). The
   * author and rank come from the SOURCE row (server data), never from the rule text; the
   * resolver (`services/memory-log/rules.ts`) re-derives the rank from the stored row.
   */
  rule: ['rule.set', 'rule.retired'],
  setting: ['setting.changed'],
  memory: ['memory.purged'],
  /**
   * Vault notes imported by the one-time backfill (obj 902189, §5 / §13): one event per
   * dated line of a bot's journal, profile or open-loops list, and one per decision page
   * of the workspace's knowledge base. The note file stays where it is; `raw_ref` and
   * `meta.path` point at it. Written only by `services/memory-log/backfill/`.
   */
  note: ['note.journal', 'note.profile', 'note.open_loop', 'note.decision_doc'],
} as const

type Groups = typeof MEMORY_EVENT_KIND_GROUPS
export type MemoryEventKind = Groups[keyof Groups][number]

export const MEMORY_EVENT_KINDS: readonly MemoryEventKind[] = Object.values(MEMORY_EVENT_KIND_GROUPS).flat() as MemoryEventKind[]

const KIND_SET = new Set<string>(MEMORY_EVENT_KINDS)
export function isMemoryEventKind(k: unknown): k is MemoryEventKind {
  return typeof k === 'string' && KIND_SET.has(k)
}

/**
 * Kinds that belong to ONE person (bot chats and the bot-to-bot threads they
 * started). They go to `memory/people/<userId>.db` and never to a workspace
 * file (§4 "Bot chats are not workspace data").
 */
export const PERSON_ONLY_KINDS: readonly MemoryEventKind[] = MEMORY_EVENT_KIND_GROUPS.chat
const PERSON_KIND_SET = new Set<string>(PERSON_ONLY_KINDS)
export function isPersonOnlyKind(k: string): boolean {
  return PERSON_KIND_SET.has(k)
}

/** Kinds a person file accepts: their chats, plus the purge record. */
export function kindAllowedInFile(kind: MemoryEventKind, file: MemoryFileKind): boolean {
  if (kind === 'memory.purged') return true
  return file === 'person' ? isPersonOnlyKind(kind) : !isPersonOnlyKind(kind)
}

/** Kinds whose body is capped at the (smaller) tool-result cap (§4 "Body size"). */
export const TOOL_RESULT_KINDS: readonly MemoryEventKind[] = ['session.tool_result', 'chat.tool']

// ── Files (§4 "Files") ──────────────────────────────────────────────────────

export type MemoryFileKind = 'workspace' | 'restricted' | 'person'

/**
 * Which memory file a write or a read goes to. A query can only see the file
 * it was opened on, so this IS the workspace wall.
 *   workspace  → memory/<ws>.db
 *   restricted → memory/<ws>.restricted.db (restricted calls, §12)
 *   person     → memory/people/<userId>.db (one person's bot chats)
 */
export type MemoryFileRef =
  | { kind: 'workspace'; workspace: string }
  | { kind: 'restricted'; workspace: string }
  | { kind: 'person'; userId: number }

/** Citation prefix per file kind: `ev 123`, `ev r123`, `ev p123` (§4). */
export const CITE_PREFIX: Record<MemoryFileKind, string> = { workspace: '', restricted: 'r', person: 'p' }

// ── Index layer (obj 902186, §9) ────────────────────────────────────────────

/**
 * What the derived entity index points from. `entity_key` per kind:
 *   person   lowercased email, `user:<id>`, or `name:<lowercased name>`
 *   company  the call's company_key (lowercased domain or slug)
 *   decision the decision id     rule  the rule's subject key (rules.ts `ruleSubjectKey`)
 *   card     the card id         pr    the PR number
 */
export const MEMORY_ENTITY_KINDS = ['person', 'company', 'decision', 'rule', 'card', 'pr'] as const
export type MemoryEntityKind = typeof MEMORY_ENTITY_KINDS[number]

/** How an event or segment relates to the entity. */
export const MEMORY_ENTITY_ROLES = ['actor', 'subject', 'attendee', 'speaker', 'mention'] as const
export type MemoryEntityRole = typeof MEMORY_ENTITY_ROLES[number]

/** Digest scopes (the `digests.scope` CHECK list). */
export const MEMORY_DIGEST_SCOPES = ['card', 'session', 'call', 'day'] as const
export type MemoryDigestScope = typeof MEMORY_DIGEST_SCOPES[number]

/** A digest's source pointers (`digests.cites` JSON): event ids and call segment ids in the same file. */
export type MemoryDigestCite = { kind: 'event'; id: number } | { kind: 'segment'; id: number }

// ── Rows ────────────────────────────────────────────────────────────────────

export const MEMORY_ACTOR_TYPES = ['person', 'bot', 'worker', 'reviewer', 'system', 'external'] as const
export type MemoryActorType = typeof MEMORY_ACTOR_TYPES[number]

/** One event to append. Everything except uid/occurred_at/kind/actor_type is optional. */
export interface MemoryEventInput {
  /** Idempotency key, "<source>:<source row id>[:<part>]". A repeat is ignored, never an update. */
  uid: string
  /** ISO-8601 time the thing happened (source time). Stored as UTC. */
  occurred_at: string
  kind: MemoryEventKind
  actor_type: MemoryActorType
  actor?: string | null
  card_id?: number | null
  session_id?: string | null
  chat_lane?: string | null
  call_id?: number | null
  decision_id?: number | null
  title?: string
  body?: string
  /** Where the original lives: "transcript:<sid>.jsonl#L812", "table:decisions#41". */
  raw_ref?: string | null
  meta?: Record<string, unknown>
  /** A correction points at the event id it corrects. The old row is never changed. */
  supersedes?: number | null
}

/** A stored event row (what a reader gets back). */
export interface MemoryEventRow {
  id: number
  uid: string
  occurred_at: string
  recorded_at: string
  kind: MemoryEventKind
  actor_type: MemoryActorType
  actor: string | null
  card_id: number | null
  session_id: string | null
  chat_lane: string | null
  call_id: number | null
  decision_id: number | null
  title: string
  body: string
  body_sha256: string | null
  body_truncated: 0 | 1
  raw_ref: string | null
  meta: string
  redactions: number
  supersedes: number | null
  schema_v: number
}

// ── Calls (§6 "One normalized format") ──────────────────────────────────────

export const CALL_SOURCES = ['granola', 'supercut', 'phone', 'upload', 'other'] as const
export const MEETING_TYPES = ['internal', 'client', 'prospect', 'unknown'] as const
export const CALL_VISIBILITIES = ['workspace', 'restricted'] as const
export const CALL_SIDES = ['internal', 'external', 'unknown'] as const
export type CallSource = typeof CALL_SOURCES[number]
export type MeetingType = typeof MEETING_TYPES[number]
export type CallVisibility = typeof CALL_VISIBILITIES[number]

/** Prefix of a call intake token (obj 902184, §6 "Intake API"); stored as a sha256 hash only. */
export const CALL_INTAKE_TOKEN_PREFIX = 'mci_'

export interface NormalizedCallSegment {
  seq: number
  speaker_label?: string | null
  speaker?: string | null
  side?: typeof CALL_SIDES[number] | null
  /** ISO times; stored as ms offsets from the call's started_at. */
  start?: string | null
  end?: string | null
  text: string
}

export interface NormalizedCall {
  uid: string
  source: typeof CALL_SOURCES[number]
  title: string
  started_at: string
  ended_at?: string | null
  meeting_type: typeof MEETING_TYPES[number]
  company?: string | null
  company_key?: string | null
  attendees?: Array<{ name?: string; email?: string; side?: 'internal' | 'external'; speaker_labels?: string[] }>
  /** A LINK only; media is never copied. */
  recording_url?: string | null
  source_url?: string | null
  /** Default 'workspace'. 'restricted' sends every row of the call to <ws>.restricted.db. */
  visibility?: typeof CALL_VISIBILITIES[number]
  retention?: string
  consent_basis?: string | null
  segments: NormalizedCallSegment[]
  links?: { card_ids?: number[] }
  /** Who ingested it: "granola-poller", "user:3", "intake-token:7". */
  ingested_by: string
}

// ── Body caps (§4 "Body size") ──────────────────────────────────────────────

export const MEMORY_BODY_CAP_SETTINGS = {
  body: 'memory_body_max_chars',
  toolResult: 'memory_tool_result_max_chars',
} as const

export const MEMORY_BODY_CAP_DEFAULTS = { body: 32_000, toolResult: 8_000 } as const

/** How many trailing characters a capped tool result keeps (head + this tail). */
export const MEMORY_TOOL_RESULT_TAIL = 1_000

// ── Rules (obj 902190, §10 "Rules and who wrote them") ──────────────────────

/**
 * Who stated a rule, highest authority first. `owner` = the install owner typing in
 * the browser (a VERIFIED owner stamp, a decision the owner chose, a rule the owner
 * saved with a click). `member` = a verified team member. Everything a bot, worker,
 * API caller or the system wrote is rank 3, whatever its text claims.
 */
export const RULE_AUTHORS = ['owner', 'member', 'bot', 'worker', 'system'] as const
export type RuleAuthor = typeof RULE_AUTHORS[number]

/** Lower wins. A bot can never raise a rule's rank. */
export const RULE_RANK: Record<RuleAuthor, 1 | 2 | 3> = { owner: 1, member: 2, bot: 3, worker: 3, system: 3 }

/**
 * The server-known reasons a rule may carry `author: owner`. The resolver gives rank 1
 * only to a row written by a person (`actor_type = 'person'`) with one of these.
 */
export const OWNER_RULE_BASES = ['verified_owner_message', 'owner_decision', 'owner_click'] as const
export type OwnerRuleBasis = typeof OWNER_RULE_BASES[number]

/** `workspace` (every card), `card:<id>` (one card) or `bot:<slug>` (one bot). */
export type RuleScope = 'workspace' | `card:${number}` | `bot:${string}`

export type RuleStatus = 'effective' | 'superseded' | 'overruled' | 'retired' | 'applied'

/** One rule event as the resolver reports it. */
export interface RuleView {
  event_id: number
  uid: string
  action: 'set' | 'retire'
  occurred_at: string
  subject: string
  scope: RuleScope
  text: string
  author: RuleAuthor
  rank: 1 | 2 | 3
  actor: string | null
  card_id: number | null
  /** Where the rule came from: the source message, card, decision or table row. */
  raw_ref: string | null
  /**
   * effective  — in force for this context.
   * superseded — replaced by a newer rule of the same (or higher) authority; kept as history.
   * overruled  — conflicts with a higher-ranked rule (an owner rule beats a bot rule).
   * retired    — ended by a `rule.retired` event.
   * applied    — (retire rows only) this retirement took effect. A retire that tried to
   *              end a higher-ranked rule is `overruled` instead.
   */
  status: RuleStatus
  /** The event that superseded / retired / overruled this one. */
  by_event_id: number | null
  /** `[src: ev <id> · YYYY-MM-DD HH:MMZ]` */
  cite: string
}

export interface RuleSetResult {
  workspace: string
  /** The context the rules were resolved for: workspace rules plus these narrower scopes. */
  context: { card: number | null; bot: string | null }
  effective: RuleView[]
  /** Every other rule row (superseded, overruled, retired, and the retire events). Never deleted. */
  history: RuleView[]
}
