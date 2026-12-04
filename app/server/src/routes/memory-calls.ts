/**
 * Call intake for the event log (obj 902184, docs/design/EVENT-LOG-MEMORY.md §6).
 * Mounted at /api/memory BEFORE the read-only memory router (routes/memory.ts), which
 * keeps every read; this router owns the few WRITE doors and the admin screens.
 *
 * | route                                   | who                                   | what |
 * |-----------------------------------------|---------------------------------------|------|
 * | POST /calls                             | `mci_` intake token, or a member in the browser | a NormalizedCall (JSON) |
 * | POST /calls/upload                      | same                                  | a transcript file (.vtt .srt .txt .docx .md .json), multipart `file` |
 * | POST /calls/phone                       | same                                  | an audio link / audio + consent_basis → Deepgram → call |
 * | POST /calls/supercut                    | an admin in the browser               | pull one Supercut recording with the install's SUPERCUT_API_TOKEN |
 * | GET  /calls?workspace=&limit=&cursor=   | as /api/memory reads                  | recent calls in one workspace (no transcript) |
 * | GET/POST/DELETE /call-intake/tokens     | admin (create / revoke: in the browser) | `mci_` tokens; the token is shown once |
 * | GET  /calls-unsorted, POST /calls-unsorted/:id/{assign,dismiss} | admin (decide: in the browser) | the unsorted queue |
 *
 * The workspace is the TOKEN's, or one the signed-in member is in (admins: any).
 * Nothing in a call body chooses it. Every write goes through `ingestCall`
 * (validation, rules, same-workspace card links, dedupe, `appendCall` with write-time
 * redaction). Writes are refused while `memory_call_ingest_enabled` is off (no row = off).
 * Agent keys and card sessions cannot write calls (use an intake token).
 */
import { Router, type Request, type Response } from 'express'
import multer from 'multer'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { authenticatedViaCookie } from '../lib/message-provenance.js'
import { CALL_INTAKE_TOKEN_PREFIX, CITE_PREFIX } from '../../../shared/memory-log.js'
import { memoryAccessForRequest, memoryToolsEnabled } from '../services/memory-log/access.js'
import { withMemoryReader, toMemoryFileRef } from '../services/memory-log/store.js'
import { callIngestEnabled } from '../services/memory-log/calls/directory.js'
import { findExistingCall, ingestCall, type CallIngestResult } from '../services/memory-log/calls/ingest.js'
import {
  createCallIntakeToken,
  decideUnsortedCall,
  listCallIntakeTokens,
  listUnsortedCalls,
  resolveCallIntakeToken,
  revokeCallIntakeToken,
  touchCallIntakeToken,
  unsortedCallPayload,
  type CallIntakeTokenRow,
} from '../services/memory-log/calls/intake-store.js'
import { UPLOAD_MAX_BYTES, uploadToCalls } from '../services/memory-log/calls/upload.js'
import { DeepgramError, deepgramToCall, transcribeWithDeepgram, validatePhoneIntake } from '../services/memory-log/calls/phone.js'
import { SupercutError, fetchSupercutRecording, supercutToCall } from '../services/memory-log/calls/supercut.js'

const router = Router()

// ── Caller ──────────────────────────────────────────────────────────────────

type Caller =
  | { kind: 'token'; workspace: string; ingestedBy: string; key: string; token: CallIntakeTokenRow }
  | { kind: 'person'; workspace: string; ingestedBy: string; key: string; userId: number }

function tokenFrom(req: Request): string | null {
  const h = req.headers['x-intake-token']
  if (typeof h === 'string' && h.trim()) return h.trim()
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith(`Bearer ${CALL_INTAKE_TOKEN_PREFIX}`)) return auth.slice(7).trim()
  const q = req.query.token
  return typeof q === 'string' && q.startsWith(CALL_INTAKE_TOKEN_PREFIX) ? q.trim() : null
}

/** A person signed in to the app in the browser (cookie), never a key, a card token or a card browser. */
function isBrowserPerson(req: AuthRequest): boolean {
  return !!req.user && req.authVia === 'session' && !req.agentKey && !req.sessionFile && !req.cardBrowser && authenticatedViaCookie(req)
}

function isAdminBrowser(req: AuthRequest): boolean {
  return isBrowserPerson(req) && req.user?.role === 'admin'
}

function memberOf(userId: number, role: string | undefined, workspace: string): boolean {
  const db = getDb()
  if (!db.prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(workspace)) return false
  if (role === 'admin') return true
  return !!db.prepare('SELECT 1 FROM user_workspaces WHERE user_id = ? AND workspace = ?').get(userId, workspace)
}

const RATE_PER_MINUTE = 60
const hits = new Map<string, number[]>()
function rateAllow(key: string, now = Date.now()): boolean {
  const list = (hits.get(key) ?? []).filter(t => now - t < 60_000)
  if (list.length >= RATE_PER_MINUTE) { hits.set(key, list); return false }
  list.push(now)
  hits.set(key, list)
  return true
}
export function resetCallIntakeRateLimits(): void { hits.clear() }

/**
 * Resolve the writer of a call. A request carrying an `mci_` token is the token
 * (no login is read); anything else must be a member signed in in the browser.
 * Sends the refusal itself and returns null.
 */
function writeCaller(req: Request, res: Response, next: (c: Caller) => void): void {
  const db = getDb()
  if (!callIngestEnabled(db)) {
    res.status(403).json({ error: 'Call ingest is switched off on this install (settings.memory_call_ingest_enabled)', code: 'call_ingest_disabled' })
    return
  }
  const raw = tokenFrom(req)
  if (raw) {
    const token = resolveCallIntakeToken(db, raw)
    if (!token) {
      res.status(401).json({ error: 'Unknown or revoked call intake token', code: 'bad_intake_token' })
      return
    }
    const bodyWs = (req.body as Record<string, unknown> | undefined)?.workspace ?? req.query.workspace
    if (bodyWs !== undefined && bodyWs !== token.workspace) {
      res.status(403).json({ error: 'An intake token writes to its own workspace only; leave workspace out', code: 'workspace_fixed_by_token' })
      return
    }
    if (!rateAllow(`token:${token.id}`)) {
      res.status(429).json({ error: 'Too many calls from this token this minute', code: 'rate_limited' })
      return
    }
    touchCallIntakeToken(db, token.id)
    next({ kind: 'token', workspace: token.workspace, ingestedBy: `intake-token:${token.id}`, key: `token:${token.id}`, token })
    return
  }
  requireAuth(req as AuthRequest, res, () => {
    const r = req as AuthRequest
    if (!isBrowserPerson(r)) {
      res.status(403).json({ error: 'Calls are added by a person signed in to the app, or with a call intake token (mci_). Agent keys and card sessions cannot add calls.', code: 'person_or_intake_token' })
      return
    }
    const ws = (req.body as Record<string, unknown> | undefined)?.workspace ?? req.query.workspace
    if (typeof ws !== 'string' || !ws.trim()) {
      res.status(400).json({ error: 'workspace is required (one workspace you are in)', code: 'workspace_required' })
      return
    }
    if (!memberOf(r.user!.id, r.user!.role, ws.trim())) {
      res.status(403).json({ error: `You are not a member of workspace '${ws.trim()}'`, code: 'workspace_forbidden' })
      return
    }
    if (!rateAllow(`person:${r.user!.id}`)) {
      res.status(429).json({ error: 'Too many calls this minute', code: 'rate_limited' })
      return
    }
    next({ kind: 'person', workspace: ws.trim(), ingestedBy: `user:${r.user!.id}`, key: `person:${r.user!.id}`, userId: r.user!.id })
  })
}

function send(res: Response, r: CallIngestResult): void {
  if (!r.ok) {
    res.status(r.status).json({ error: r.error, code: r.code })
    return
  }
  res.status(r.outcome === 'ingested' ? 201 : 200).json(r)
}

// ── Writes ──────────────────────────────────────────────────────────────────

router.post('/calls', (req, res) => {
  writeCaller(req, res, caller => {
    const body = { ...(req.body as Record<string, unknown>) }
    delete body.workspace
    send(res, ingestCall(caller.workspace, body, { ingestedBy: caller.ingestedBy }))
  })
})

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 20 } })

function parseJsonField<T>(v: unknown): T | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  try { return JSON.parse(v) as T } catch { return undefined }
}

router.post('/calls/upload', (req: Request, res: Response) => {
  upload.single('file')(req, res, err => {
    if (err) {
      const tooBig = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
      res.status(tooBig ? 413 : 400).json({ error: tooBig ? `The file is larger than ${UPLOAD_MAX_BYTES / 1024 / 1024} MB` : 'The upload could not be read', code: tooBig ? 'too_large' : 'bad_upload' })
      return
    }
    writeCaller(req, res, caller => {
      const file = (req as Request & { file?: { originalname: string; buffer: Buffer } }).file
      if (!file) {
        res.status(400).json({ error: 'Attach the transcript as the multipart field "file"', code: 'file_required' })
        return
      }
      const f = req.body as Record<string, unknown>
      let calls
      try {
        calls = uploadToCalls(Buffer.from(file.originalname, 'latin1').toString('utf8'), file.buffer, {
          title: typeof f.title === 'string' ? f.title : undefined,
          started_at: typeof f.started_at === 'string' ? f.started_at : undefined,
          attendees: parseJsonField(f.attendees),
          recording_url: typeof f.recording_url === 'string' && f.recording_url ? f.recording_url : undefined,
          consent_basis: typeof f.consent_basis === 'string' ? f.consent_basis : undefined,
          meeting_type: typeof f.meeting_type === 'string' && f.meeting_type ? f.meeting_type : undefined,
          visibility: typeof f.visibility === 'string' && f.visibility ? f.visibility : undefined,
          card_ids: parseJsonField<number[]>(f.card_ids),
        }, { ingestedBy: caller.ingestedBy })
      } catch (e) {
        res.status(400).json({ error: (e as Error).message, code: 'bad_transcript' })
        return
      }
      const results = calls.map(c => ingestCall(caller.workspace, c, { ingestedBy: caller.ingestedBy }))
      const failed = results.find(r => !r.ok)
      if (failed && results.length === 1) {
        send(res, failed)
        return
      }
      res.status(results.some(r => r.ok && r.outcome === 'ingested') ? 201 : 200).json({ ok: !failed, results })
    })
  })
})

router.post('/calls/phone', (req, res) => {
  writeCaller(req, res, caller => {
    void (async () => {
      const body = { ...(req.body as Record<string, unknown>) }
      delete body.workspace
      const v = validatePhoneIntake(body)
      if (!v.ok) {
        res.status(400).json({ error: v.error, code: v.code })
        return
      }
      // A re-import is caught BEFORE paying for a second transcription.
      const existing = findExistingCall(caller.workspace, v.uid)
      if (existing) {
        res.status(200).json({ ok: true, outcome: 'duplicate', workspace: caller.workspace, call: { ref: `call ${CITE_PREFIX[existing.file]}${existing.id}`, id: existing.id, file: existing.file, uid: v.uid, segments: existing.segments } })
        return
      }
      let resp
      try {
        resp = await transcribeWithDeepgram(v.audio, process.env.DEEPGRAM_API_KEY ?? '')
      } catch (e) {
        const status = e instanceof DeepgramError ? e.status : 502
        res.status(status).json({ error: e instanceof DeepgramError ? e.message : 'Transcription failed', code: 'transcription_failed' })
        return
      }
      const call = deepgramToCall(resp, v.intake, v.uid, { ingestedBy: caller.ingestedBy, audioUrl: 'url' in v.audio ? v.audio.url : null })
      if (call.segments.length === 0) {
        res.status(422).json({ error: 'Deepgram returned no speech for this audio', code: 'no_speech' })
        return
      }
      send(res, ingestCall(caller.workspace, call, { ingestedBy: caller.ingestedBy }))
    })().catch(err => {
      console.error('[memory-calls] phone ingest failed:', err instanceof Error ? err.message : err)
      if (!res.headersSent) res.status(500).json({ error: 'phone ingest failed', code: 'internal_error' })
    })
  })
})

router.post('/calls/supercut', requireAuth, (req: AuthRequest, res: Response) => {
  if (!isAdminBrowser(req)) {
    res.status(403).json({ error: 'Only an admin signed in in the browser can pull a Supercut recording (it uses the install\'s Supercut account).', code: 'admin_browser_only' })
    return
  }
  if (!callIngestEnabled()) {
    res.status(403).json({ error: 'Call ingest is switched off on this install (settings.memory_call_ingest_enabled)', code: 'call_ingest_disabled' })
    return
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  const ws = typeof body.workspace === 'string' ? body.workspace.trim() : ''
  const id = typeof body.recording_id === 'string' ? body.recording_id.trim() : ''
  if (!ws || !memberOf(req.user!.id, req.user!.role, ws)) {
    res.status(400).json({ error: 'workspace is required and must exist', code: 'workspace_required' })
    return
  }
  const token = process.env.SUPERCUT_API_TOKEN ?? ''
  if (!token) {
    res.status(503).json({ error: 'SUPERCUT_API_TOKEN is not set (Settings → Secrets)', code: 'supercut_not_connected' })
    return
  }
  if (findExistingCall(ws, `supercut:${id}`)) {
    const existing = findExistingCall(ws, `supercut:${id}`)!
    res.status(200).json({ ok: true, outcome: 'duplicate', workspace: ws, call: { ref: `call ${CITE_PREFIX[existing.file]}${existing.id}`, id: existing.id, file: existing.file, uid: `supercut:${id}`, segments: existing.segments } })
    return
  }
  void (async () => {
    try {
      const { recording, transcript } = await fetchSupercutRecording(id, token)
      const call = supercutToCall(recording, transcript, { ingestedBy: `supercut-import:user:${req.user!.id}` })
      if (call.segments.length === 0) {
        res.status(422).json({ error: 'The Supercut recording has no transcript yet', code: 'no_transcript' })
        return
      }
      send(res, ingestCall(ws, call, { ingestedBy: call.ingested_by }))
    } catch (e) {
      const status = e instanceof SupercutError ? (e.status === 404 ? 404 : e.status === 400 ? 400 : 502) : 500
      res.status(status).json({ error: e instanceof Error ? e.message : 'Supercut import failed', code: 'supercut_failed' })
    }
  })()
})

// ── Reads ───────────────────────────────────────────────────────────────────

interface CallListRow {
  id: number; uid: string; source: string; title: string; started_at: string; ended_at: string | null
  meeting_type: string; company: string | null; segment_count: number; recording_url: string | null
  source_url: string | null; visibility: string; ingested_at: string
}

router.get('/calls', requireAuth, (req: AuthRequest, res: Response) => {
  if (!memoryToolsEnabled()) {
    res.status(403).json({ error: 'Memory search is switched off on this install (settings.memory_tools_enabled)', code: 'memory_tools_disabled' })
    return
  }
  const access = memoryAccessForRequest(req, req.query.workspace)
  if (!access.ok) {
    res.status(access.status).json({ error: access.error, code: access.code })
    return
  }
  const { scope } = access.access
  if (scope.cards.kind === 'own') {
    res.status(403).json({ error: 'A card session reads calls through memory_search / memory_read', code: 'use_internal_route' })
    return
  }
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1), 200)
  const files: Array<'workspace' | 'restricted'> = scope.restricted ? ['workspace', 'restricted'] : ['workspace']
  const calls = files.flatMap(file => withMemoryReader(toMemoryFileRef({ kind: file, workspace: scope.workspace }), db =>
    (db.prepare(
      `SELECT id, uid, source, title, started_at, ended_at, meeting_type, company, segment_count, recording_url, source_url, visibility, ingested_at
         FROM calls ORDER BY started_at DESC, id DESC LIMIT ?`,
    ).all(limit) as CallListRow[]).map(c => ({ ...c, ref: `call ${CITE_PREFIX[file]}${c.id}`, file })), [] as Array<CallListRow & { ref: string; file: string }>))
  calls.sort((a, b) => b.started_at.localeCompare(a.started_at))
  res.json({ workspace: scope.workspace, ingest_enabled: callIngestEnabled(), calls: calls.slice(0, limit) })
})

// ── Intake tokens (admin) ───────────────────────────────────────────────────

router.get('/call-intake/tokens', requireAuth, (req: AuthRequest, res: Response) => {
  if (req.user?.role !== 'admin' || req.agentKey || req.sessionFile || req.cardBrowser) {
    res.status(403).json({ error: 'Admins only.', code: 'admin_only' })
    return
  }
  const ws = typeof req.query.workspace === 'string' && req.query.workspace ? req.query.workspace : null
  res.json({ tokens: listCallIntakeTokens(getDb(), ws) })
})

router.post('/call-intake/tokens', requireAuth, (req: AuthRequest, res: Response) => {
  if (!isAdminBrowser(req)) {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can make a call intake token.', code: 'admin_browser_only' })
    return
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  const ws = typeof body.workspace === 'string' ? body.workspace.trim() : ''
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : ''
  if (!ws || !memberOf(req.user!.id, 'admin', ws)) {
    res.status(400).json({ error: 'workspace is required and must exist', code: 'workspace_required' })
    return
  }
  if (!name) {
    res.status(400).json({ error: 'name is required (for example "Phone provider webhook")', code: 'name_required' })
    return
  }
  const { token, row } = createCallIntakeToken(getDb(), { workspace: ws, name, createdBy: req.user!.id })
  res.status(201).json({ token, source: row, note: 'Copy the token now: it is shown once and stored only as a hash.' })
})

router.delete('/call-intake/tokens/:id', requireAuth, (req: AuthRequest, res: Response) => {
  if (!isAdminBrowser(req)) {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can revoke a call intake token.', code: 'admin_browser_only' })
    return
  }
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0 || !revokeCallIntakeToken(getDb(), id)) {
    res.status(404).json({ error: 'No live token with that id', code: 'not_found' })
    return
  }
  res.json({ ok: true })
})

// ── Unsorted queue (admin) ──────────────────────────────────────────────────

router.get('/calls-unsorted', requireAuth, (req: AuthRequest, res: Response) => {
  if (req.user?.role !== 'admin' || req.agentKey || req.sessionFile || req.cardBrowser) {
    res.status(403).json({ error: 'Admins only.', code: 'admin_only' })
    return
  }
  res.json({ calls: listUnsortedCalls(getDb(), req.query.status === 'all' ? 'all' : 'pending') })
})

router.post('/calls-unsorted/:id/:decision', requireAuth, (req: AuthRequest, res: Response) => {
  if (!isAdminBrowser(req)) {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can sort a call.', code: 'admin_browser_only' })
    return
  }
  const db = getDb()
  const id = Number(req.params.id)
  const item = Number.isInteger(id) && id > 0 ? unsortedCallPayload(db, id) : null
  if (!item || item.row.status !== 'pending') {
    res.status(404).json({ error: 'No pending unsorted call with that id', code: 'not_found' })
    return
  }
  if (req.params.decision === 'dismiss') {
    decideUnsortedCall(db, id, { status: 'dismissed', workspace: null, by: req.user!.id })
    res.json({ ok: true, status: 'dismissed' })
    return
  }
  if (req.params.decision !== 'assign') {
    res.status(404).json({ error: 'Unknown action (assign or dismiss)', code: 'not_found' })
    return
  }
  const ws = typeof req.body?.workspace === 'string' ? req.body.workspace.trim() : ''
  if (!ws || !memberOf(req.user!.id, 'admin', ws)) {
    res.status(400).json({ error: 'workspace is required and must exist', code: 'workspace_required' })
    return
  }
  const r = ingestCall(ws, item.call, { ingestedBy: `user:${req.user!.id}` })
  if (!r.ok) {
    send(res, r)
    return
  }
  decideUnsortedCall(db, id, { status: 'assigned', workspace: ws, by: req.user!.id })
  res.status(r.outcome === 'ingested' ? 201 : 200).json({ ...r, status: 'assigned' })
})

export default router
