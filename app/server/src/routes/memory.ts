/**
 * Read-only memory search over the event log (obj 902183, docs/design/EVENT-LOG-MEMORY.md §8).
 *
 * Two doors, one core (services/memory-log/search.ts + sql.ts):
 *
 *   /api/memory/*                               a signed-in person or an agent key (MCP re-issues
 *                                               its calls here with the caller's own key)
 *   /api/internal/objectives/:id/memory-log/*   a card worker, with its OWN X-CC-Session-Token
 *                                               (on CARD_SESSION_ROUTES, so a jailed worker can call it)
 *
 * | route                                  | what                                              |
 * |----------------------------------------|---------------------------------------------------|
 * | GET  search?q=&kinds=&card=&call=&company=&actor=&since=&until=&limit=&cursor=&syntax= | events + call segments, best first |
 * | GET  events/:id?context=N              | one event (+ N rows around it)                    |
 * | GET  calls/:id?from=&to=               | a call, its links and segments in a range         |
 * | GET  cards/:id/timeline?since=&limit=&cursor= | every event of one card, oldest first      |
 * | GET  schema                            | readable tables, columns, kinds, example queries  |
 * | POST sql {sql, params?, limit?}        | one read-only query (sql-guard.ts + child runner) |
 * | GET  status?workspace=&window_hours=&days= | health COUNTS per workspace (obj 902191, §16)  |
 * | GET  rules?card=&bot=&subject=&history= | the effective standing rules (owner > member > bot) + history (obj 902190) |
 * | GET  entities?kind=&q=&limit=          | the derived entity index, one row per entity (whole-file callers only; obj 902186) |
 * | GET  entities/:kind/:key?limit=&cursor= | every pointer to one person / company / decision / rule / card / PR, with cites |
 * | GET  digests/:scope/:key?history=      | the current session / card / call / day digest (+ superseded ones) |
 *
 * The workspace comes from the caller (services/memory-log/access.ts), never from
 * the query; the internal mirror takes no workspace parameter at all. Nothing
 * here writes to a memory file. Off until `settings.memory_tools_enabled='1'`
 * (§13 step 2). Every call is rate limited per caller and logged in
 * `memory_query_log` (hash of the text, never the text).
 *
 * The internal mirror answers in an untrusted-content frame by default
 * (boundary 20: the log holds chat messages, tool output and call transcripts
 * written by people and models), because a worker reads it straight into its
 * context; `?format=json` gives the bare JSON. The public route answers JSON;
 * the MCP tools frame it (routes/agent-mcp.ts).
 */
import { Router, type Request, type Response } from 'express'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { sessionTokenFromHeaders } from '../lib/session-trust.js'
import { resolveCardSessionCaller, withSandboxCardGuard } from '../lib/card-session-scope.js'
import {
  logMemoryQuery,
  memoryAccessForCard,
  memoryHealthAccessForRequest,
  memoryAccessForRequest,
  memoryRateAllow,
  memoryToolsEnabled,
  type MemoryAccess,
  type MemoryAccessResult,
  type MemoryQueryKind,
} from '../services/memory-log/access.js'
import {
  MemoryQueryError,
  frameMemoryResult,
  memoryCardTimeline,
  memorySchemaInfo,
  readMemoryCall,
  readMemoryEvent,
  searchMemory,
} from '../services/memory-log/search.js'
import { MemorySqlError, runMemorySql } from '../services/memory-log/sql.js'
import { memoryHealthReport } from '../services/memory-log/health.js'
import { getDb } from '../db/index.js'
import { effectiveRules, parseRuleScope } from '../services/memory-log/rules.js'
import { listEntities, lookupEntity, readDigest } from '../services/memory-log/index-read.js'

interface Op {
  kind: MemoryQueryKind
  label: string
  /** Text that is hashed into the query log (search words, SQL). */
  text?: string
  run: (access: MemoryAccess) => Promise<{ body: Record<string, unknown>; rows: number }> | { body: Record<string, unknown>; rows: number }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined)

function searchOp(req: Request): Op {
  const q = req.query
  return {
    kind: 'search',
    label: 'memory_search',
    text: str(q.q),
    run: a => {
      const r = searchMemory(a.scope, {
        q: str(q.q), syntax: str(q.syntax), kinds: str(q.kinds), card: str(q.card), call: str(q.call),
        company: str(q.company), actor: str(q.actor), since: str(q.since), until: str(q.until),
        limit: str(q.limit), cursor: str(q.cursor),
      })
      return { body: r as unknown as Record<string, unknown>, rows: r.hits.length }
    },
  }
}

function eventOp(req: Request, idParam: string): Op {
  return {
    kind: 'read',
    label: 'memory_read',
    run: a => ({ body: readMemoryEvent(a.scope, req.params[idParam], str(req.query.context)) as unknown as Record<string, unknown>, rows: 1 }),
  }
}

function callOp(req: Request, idParam: string): Op {
  return {
    kind: 'read',
    label: 'memory_read',
    run: a => ({ body: readMemoryCall(a.scope, req.params[idParam], str(req.query.from), str(req.query.to)), rows: 1 }),
  }
}

function timelineOp(req: Request, idParam: string): Op {
  return {
    kind: 'read',
    label: 'memory_read',
    run: a => {
      const r = memoryCardTimeline(a.scope, req.params[idParam], { since: str(req.query.since), limit: str(req.query.limit), cursor: str(req.query.cursor) })
      return { body: r as unknown as Record<string, unknown>, rows: r.events.length }
    },
  }
}

/**
 * The effective standing rules of the caller's workspace (services/memory-log/rules.ts):
 * owner-typed rules outrank bot-written ones; superseded / overruled rows come back
 * as `history`. Card-scoped rules are included only for a card the caller may see
 * (a card worker: its own card, which is also the default context).
 */
function rulesOp(req: Request): Op {
  return {
    kind: 'read',
    label: 'memory_rules',
    run: a => {
      const rawCard = str(req.query.card)
      let card: number | null = null
      if (rawCard !== undefined && rawCard !== '') {
        card = Number(rawCard.replace(/^#/, ''))
        if (!Number.isSafeInteger(card) || card <= 0) throw new MemoryQueryError('bad_card', 'card must be a card number')
      }
      const g = a.scope.cards
      if (g.kind === 'own' && card === null) card = g.cardId
      if (card !== null) {
        const visible = g.kind === 'all' || (g.kind === 'own' && g.cardId === card) || (g.kind === 'filter' && g.allow([card]).has(card))
        if (!visible) throw new MemoryQueryError('not_found', 'No such card in this memory', 404)
      }
      const rawBot = str(req.query.bot)
      const botScope = rawBot ? parseRuleScope(`bot:${rawBot}`) : null
      if (rawBot && !botScope) throw new MemoryQueryError('bad_bot', 'bot must be a bot slug')
      const r = effectiveRules(a.scope.workspace, { card, bot: botScope ? botScope.slice(4) : null, subject: str(req.query.subject) || null })
      const body = str(req.query.history) === '0' ? { ...r, history: [] } : r
      return { body: body as unknown as Record<string, unknown>, rows: r.effective.length }
    },
  }
}

/** The derived entity index (obj 902186): a shortcut to the raw rows, never a second source. */
function entitiesOp(req: Request): Op {
  return {
    kind: 'search',
    label: 'memory_entities',
    text: str(req.query.q),
    run: a => {
      const r = listEntities(a.scope, { kind: str(req.query.kind), q: str(req.query.q), limit: str(req.query.limit) })
      return { body: r as unknown as Record<string, unknown>, rows: r.entities.length }
    },
  }
}

function entityOp(req: Request): Op {
  return {
    kind: 'read',
    label: 'memory_entity',
    run: a => {
      const r = lookupEntity(a.scope, req.params.kind, req.params.key, { limit: str(req.query.limit), cursor: str(req.query.cursor) })
      return { body: r as unknown as Record<string, unknown>, rows: r.pointers.length }
    },
  }
}

function digestOp(req: Request): Op {
  return {
    kind: 'read',
    label: 'memory_digest',
    run: a => ({ body: readDigest(a.scope, req.params.scope, req.params.key, { history: str(req.query.history) }) as unknown as Record<string, unknown>, rows: 1 }),
  }
}

function schemaOp(): Op {
  return { kind: 'schema', label: 'memory_schema', run: a => ({ body: memorySchemaInfo(a.scope, a.sqlAllowed), rows: 0 }) }
}

function sqlOp(req: Request): Op {
  const body = (req.body ?? {}) as { sql?: unknown; params?: unknown; limit?: unknown }
  return {
    kind: 'sql',
    label: 'memory_sql',
    text: typeof body.sql === 'string' ? body.sql : undefined,
    run: async a => {
      const limit = body.limit === undefined ? undefined : Number(body.limit)
      const r = await runMemorySql({ workspace: a.scope.workspace, sql: body.sql, params: body.params, maxRows: limit })
      return { body: r as unknown as Record<string, unknown>, rows: r.row_count }
    },
  }
}

async function runOp(res: Response, resolved: MemoryAccessResult, op: Op, framed: { objectiveId: number } | null): Promise<void> {
  if (!memoryToolsEnabled()) {
    res.status(403).json({ error: 'Memory search is switched off on this install (settings.memory_tools_enabled)', code: 'memory_tools_disabled' })
    return
  }
  if (!resolved.ok) {
    res.status(resolved.status).json({ error: resolved.error, code: resolved.code })
    return
  }
  const a = resolved.access
  const started = Date.now()
  const log = (outcome: 'ok' | 'refused' | 'error', code: string | null, rows = 0) =>
    logMemoryQuery({ caller: a.caller, workspace: a.scope.workspace, kind: op.kind, text: op.text, rows, ms: Date.now() - started, outcome, code })
  if (op.kind === 'sql' && !a.sqlAllowed) {
    log('refused', 'sql_not_allowed')
    res.status(403).json({
      error: 'memory_sql reads the whole workspace log, and this caller may only see some of its cards. Use memory_search / memory_read instead.',
      code: 'sql_not_allowed',
    })
    return
  }
  if (!memoryRateAllow(a.caller, op.kind)) {
    log('refused', 'rate_limited')
    res.status(429).json({ error: 'Too many memory queries this minute; wait and try again', code: 'rate_limited' })
    return
  }
  try {
    const { body, rows } = await op.run(a)
    log('ok', null, rows)
    if (framed) {
      res.type('text/plain; charset=utf-8').send(frameMemoryResult(a.scope.workspace, op.label, body, { objectiveId: framed.objectiveId, reader: a.caller }))
      return
    }
    res.json(body)
  } catch (err) {
    if (err instanceof MemoryQueryError || err instanceof MemorySqlError) {
      log(err.status >= 500 ? 'error' : 'refused', err.code)
      res.status(err.status).json({ error: err.message, code: err.code })
      return
    }
    log('error', 'internal_error')
    console.error('[memory] query failed:', err instanceof Error ? err.message : err)
    res.status(500).json({ error: 'memory query failed', code: 'internal_error' })
  }
}

// ── /api/memory (people + agent keys) ───────────────────────────────────────

const router = Router()
router.use(requireAuth)

const person = (req: Request, ws: unknown) => memoryAccessForRequest(req as AuthRequest, ws)
const wsQ = (req: Request) => str(req.query.workspace)

router.get('/search', (req, res) => runOp(res, person(req, wsQ(req)), searchOp(req), null))
router.get('/events/:eventId', (req, res) => runOp(res, person(req, wsQ(req)), eventOp(req, 'eventId'), null))
router.get('/calls/:callId', (req, res) => runOp(res, person(req, wsQ(req)), callOp(req, 'callId'), null))
router.get('/cards/:cardId/timeline', (req, res) => runOp(res, person(req, wsQ(req)), timelineOp(req, 'cardId'), null))
router.get('/schema', (req, res) => runOp(res, person(req, wsQ(req)), schemaOp(), null))
router.get('/rules', (req, res) => runOp(res, person(req, wsQ(req)), rulesOp(req), null))
router.get('/entities', (req, res) => runOp(res, person(req, wsQ(req)), entitiesOp(req), null))
router.get('/entities/:kind/:key', (req, res) => runOp(res, person(req, wsQ(req)), entityOp(req), null))
router.get('/digests/:scope/:key', (req, res) => runOp(res, person(req, wsQ(req)), digestOp(req), null))
router.post('/sql', (req, res) => runOp(res, person(req, (req.body as { workspace?: unknown } | undefined)?.workspace ?? wsQ(req)), sqlOp(req), null))

/**
 * Memory health (obj 902191, EVENT-LOG-MEMORY.md §16): counts and freshness per workspace the caller
 * may see, plus install-wide ingest status for an admin. COUNTS ONLY — no row text, call title or
 * company ever leaves this route (services/memory-log/health.ts). Not behind `memory_tools_enabled`:
 * the point is to watch shadow ingest (§13 step 1) before anyone searches the log.
 */
router.get('/status', (req, res) => {
  const resolved = memoryHealthAccessForRequest(req as AuthRequest, wsQ(req))
  if (!resolved.ok) {
    res.status(resolved.status).json({ error: resolved.error, code: resolved.code })
    return
  }
  const num = (v: unknown) => (str(v) === undefined ? undefined : Number(str(v)))
  const windowHours = num(req.query.window_hours)
  const days = num(req.query.days)
  if ((windowHours !== undefined && !Number.isFinite(windowHours)) || (days !== undefined && !Number.isFinite(days))) {
    res.status(400).json({ error: 'window_hours and days must be numbers', code: 'bad_param' })
    return
  }
  try {
    res.json(memoryHealthReport(getDb(), resolved.access, { windowHours, days }))
  } catch (err) {
    console.error('[memory] health report failed:', err instanceof Error ? err.message : err)
    res.status(500).json({ error: 'memory health report failed', code: 'internal_error' })
  }
})

export default router

// ── /api/internal/objectives/:id/memory-log (card workers) ──────────────────

/** The worker's access, from its OWN session token for card `:id`. Sends the refusal itself. */
function cardAccess(req: Request, res: Response): MemoryAccessResult | null {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid objective id' })
    return null
  }
  const headers = req.headers as Record<string, string | string[] | undefined>
  if (!sessionTokenFromHeaders(headers)) {
    res.status(401).json({ error: 'X-CC-Session-Token (CC_SESSION_TOKEN) is required', code: 'session_token_required' })
    return null
  }
  const caller = resolveCardSessionCaller(headers)
  if (!caller) {
    res.status(401).json({ error: 'Session token is invalid, expired, or its card has ended', code: 'bad_token' })
    return null
  }
  if (caller.id !== id) {
    res.status(403).json({ error: "A session may only search memory through its own card's route", code: 'not_own_card' })
    return null
  }
  return memoryAccessForCard(caller)
}

function internal(op: (req: Request) => Op) {
  return withSandboxCardGuard(async (req: Request, res: Response) => {
    // The internal mirror never takes a workspace: the card's own workspace is the only one.
    if (req.query.workspace !== undefined || (req.body && typeof req.body === 'object' && 'workspace' in req.body)) {
      res.status(400).json({ error: 'The internal memory routes take no workspace; the card\'s own workspace is used', code: 'workspace_not_allowed' })
      return
    }
    const access = cardAccess(req, res)
    if (!access) return
    await runOp(res, access, op(req), str(req.query.format) === 'json' ? null : { objectiveId: Number(req.params.id) })
  })
}

export function registerInternalMemoryLogRoutes(r: Router): void {
  r.get('/objectives/:id/memory-log/search', internal(searchOp))
  r.get('/objectives/:id/memory-log/events/:eventId', internal(req => eventOp(req, 'eventId')))
  r.get('/objectives/:id/memory-log/calls/:callId', internal(req => callOp(req, 'callId')))
  r.get('/objectives/:id/memory-log/cards/:cardId/timeline', internal(req => timelineOp(req, 'cardId')))
  r.get('/objectives/:id/memory-log/schema', internal(() => schemaOp()))
  r.get('/objectives/:id/memory-log/rules', internal(rulesOp))
  r.get('/objectives/:id/memory-log/entities/:kind/:key', internal(entityOp))
  r.get('/objectives/:id/memory-log/digests/:scope/:key', internal(digestOp))
  r.post('/objectives/:id/memory-log/sql', internal(sqlOp))
}
