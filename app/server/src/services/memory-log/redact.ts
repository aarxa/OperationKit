/**
 * Write-time redaction for the permanent event log (obj 902182, design
 * docs/design/EVENT-LOG-MEMORY.md §7).
 *
 * The event log is append-only and searchable forever, so a secret that
 * reaches a row cannot be taken back without a recorded purge. Every string a
 * log writer stores (event title, body, raw_ref, meta values, call segment
 * text) and every bot memory file a chat bot saves goes through
 * `redactForLog` FIRST, before the INSERT, so the FTS index (an external
 * content table fed by an insert trigger) only ever sees the redacted text.
 *
 * Policy, in this order (one policy, built on services/secret-redaction.ts —
 * the same known-value registry and the same PATTERN_RULES, nothing forked):
 *
 *   1. Normalize a COPY for matching: NFKC, strip zero-width / bidi / other
 *      format characters, fold Cyrillic and Greek look-alike letters, decode
 *      `%XX` and JSON escapes (`\uXXXX`, `\n`, `\"`, …). Matches on the copy are
 *      mapped back to offsets in the original, and the ORIGINAL is cut there.
 *   2. Re-join keys broken over a line break (any token run wrapped onto
 *      whole-token lines, e.g. a wrapped key or base64) or over spaces (only
 *      after a known key prefix whose first chunk is too short to be a whole
 *      key: `sk-ant-api03 AAAA BBBB`).
 *   3. Known values (`findKnownSecretSpans`: secrets store, secret-looking env,
 *      `.env` files) plus their base64 / base64url / URL-encoded forms.
 *   4. Patterns: EVERY rule in PATTERN_RULES, including the low-confidence
 *      BEARER and ASSIGNMENT (the log is permanent: a false positive is cheaper
 *      than a miss), plus LOG_RULES below: Authorization / Cookie / Set-Cookie
 *      and `x-…-key|token|secret` header values, secret query parameters
 *      (`?token=`, `?key=`, `?sig=`, `access_token=`, …), upper-case env-style
 *      `*_KEY=` / `*_TOKEN=` / `*_SECRET=` / `*_PASSWORD=` assignments, the
 *      install's own `opi_` / `mci_` / `ccs_` / `ccb_` tokens, and payment card
 *      numbers (issuer prefix + length + Luhn).
 *   5. Email addresses: the local part is removed, the domain is kept
 *      (`[REDACTED:EMAIL]@example.com`) so a company is still findable by its
 *      domain. `git@`, `noreply@`, `no-reply@` and `*.noreply.github.com`
 *      addresses are not personal and stay. A caller may pass `emails:'keep'`.
 *      The structured `attendees` field of a call is not passed through here.
 *
 * Every replacement is `[REDACTED:<NAME>]` — a store key name or a family. No
 * length, prefix or hash of the value is kept. Text already carrying a
 * `[REDACTED:…]` marker is left as it is (redaction is idempotent, so a bot that
 * rewrites its whole journal never double-redacts).
 *
 * NOT covered, on purpose: base64 of a secret the registry does not know (we
 * cannot tell it from ordinary base64), certificates and public keys (public),
 * names and companies (they make calls findable). Prompt-injection text is
 * stored as text: framing is the injection defence, not redaction.
 *
 * FAIL CLOSED. `redactForLog` throws `LogRedactionError` — and the caller must
 * then store NOTHING — when the input is not text, is larger than
 * LOG_REDACT_MAX_CHARS, cannot be made clean in MAX_PASSES passes (a detector
 * still fires on the output), or anything inside the redactor throws. The
 * error message never contains the input.
 */
import { PATTERN_RULES, findKnownSecretSpans } from '../secret-redaction.js'
import { foldConfusables } from '../../lib/untrusted-content.js'

/** Inputs above this are refused rather than redacted (the event body cap is far lower). */
export const LOG_REDACT_MAX_CHARS = 16 * 1024 * 1024
/** Redaction runs again on its own output until clean; this many passes, then refuse. */
const MAX_PASSES = 3

export type LogRedactionFailure = 'not_text' | 'too_large' | 'residual' | 'unserializable' | 'internal'

export class LogRedactionError extends Error {
  readonly code: LogRedactionFailure
  constructor(code: LogRedactionFailure, detail: string) {
    // Never include the input in the message: it is the thing we failed to clean.
    super(`event-log redaction failed (${code}): ${detail}. Nothing was stored.`)
    this.name = 'LogRedactionError'
    this.code = code
  }
}

export interface LogRedactOptions {
  /** `mask` (default): `[REDACTED:EMAIL]@domain`. `keep`: addresses stay as written. */
  emails?: 'mask' | 'keep'
}

export interface LogRedactResult {
  text: string
  /** How many `[REDACTED:…]` markers this call inserted (existing markers are not counted). */
  count: number
}

// ── extra rules for the log (same shape as PATTERN_RULES) ──────────────────

interface LogRule {
  family: string
  re: RegExp
  /** Returns the replacement for the whole match, or null to leave it. Absent = replace the whole match. */
  replace?: (m: string, ...groups: string[]) => string | null
}

const PLACEHOLDER = /^(\[REDACTED|\$|\{|<|%(?![0-9A-Fa-f]{2})|\*{3})|^(null|none|true|false|undefined|changeme|example|redacted|xxx+|\.\.\.|…)$/i

function keepUnlessPlaceholder(family: string, minLen = 4) {
  return (_m: string, lead: string, value: string, tail = ''): string | null =>
    PLACEHOLDER.test(value) || value.length < minLen ? null : `${lead}[REDACTED:${family}]${tail}`
}

/** Issuer prefix + length, then Luhn. Epoch-millisecond timestamps (17…) and ids never qualify. */
function isPaymentCard(digits: string): boolean {
  const n = digits.length
  const ok =
    (/^4/.test(digits) && (n === 13 || n === 16 || n === 19)) ||
    (/^(?:5[1-5]|2(?:2[2-9]|[3-6]\d|7[01]|720))/.test(digits) && n === 16) ||
    (/^3[47]/.test(digits) && n === 15) ||
    (/^(?:6011|65|64[4-9])/.test(digits) && n >= 16 && n <= 19) ||
    (/^35(?:2[89]|[3-8]\d)/.test(digits) && n >= 16 && n <= 19)
  if (!ok) return false
  let sum = 0
  for (let i = 0; i < n; i++) {
    let d = digits.charCodeAt(n - 1 - i) - 48
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9 }
    sum += d
  }
  return sum % 10 === 0
}

const EMAIL_KEEP_LOCAL = /^(?:git|noreply|no-reply|donotreply|do-not-reply)$/i

export const LOG_RULES: LogRule[] = [
  {
    family: 'AUTH_HEADER',
    re: /\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token|Digest|Negotiate|Bot|Key)\s+)?)([^\s"',;]+)/gi,
    replace: keepUnlessPlaceholder('AUTH_HEADER'),
  },
  {
    family: 'COOKIE',
    re: /\b((?:set-)?cookie["']?\s*:\s*["']?)([^\r\n"']+)/gi,
    replace: keepUnlessPlaceholder('COOKIE'),
  },
  {
    family: 'SECRET_HEADER',
    re: /\b((?:x-[a-z0-9-]{0,40}(?:key|token|secret|signature|password)|api-key)["']?\s*:\s*["']?)([^\s"',;]+)/gi,
    replace: keepUnlessPlaceholder('SECRET_HEADER'),
  },
  {
    family: 'URL_SECRET',
    re: /([?&;](?:access_token|refresh_token|id_token|auth_token|token|key|api_key|apikey|sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential|client_secret|secret|password|code_verifier)=)([^&#\s"'<>]+)/gi,
    replace: keepUnlessPlaceholder('URL_SECRET'),
  },
  {
    family: 'ENV_ASSIGNMENT',
    re: /\b([A-Z][A-Z0-9_]{0,64}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|PRIVATE|CREDENTIAL|CREDENTIALS|DSN|SALT|COOKIE|AUTH)[A-Z0-9_]{0,64}\s*[=:]\s*["']?)([^\s"'`]+)/g,
    replace: (_m, lead, value) =>
      PLACEHOLDER.test(value) || value.length < 6 || /^[\d.]+$/.test(value) || /^(?:\/|\.\/|~\/)/.test(value) ? null : `${lead}[REDACTED:ENV_ASSIGNMENT]`,
  },
  { family: 'CC_TOKEN', re: /\b(?:opi|mci|ccs|ccb)_[A-Za-z0-9._~+/=-]{12,}/g },
  {
    family: 'PAYMENT_CARD',
    re: /(?<![\w.-])(?:\d[ -]?){12,18}\d(?![\w]|[.-]\d)/g,
    replace: (m) => (isPaymentCard(m.replace(/[ -]/g, '')) ? '[REDACTED:PAYMENT_CARD]' : null),
  },
]

const EMAIL_RULE: LogRule = {
  family: 'EMAIL',
  re: /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})(?![A-Za-z0-9-])/g,
  replace: (_m, local, domain) =>
    EMAIL_KEEP_LOCAL.test(local) || /(?:^|\.)noreply\.github\.com$/i.test(domain) ? null : `[REDACTED:EMAIL]@${domain}`,
}

// ── normalized views ───────────────────────────────────────────────────────

/** A matching copy of the input: `text[j]` came from `orig[start[j] .. end[j])`. Empty arrays = the input itself. */
interface View {
  text: string
  start: Int32Array
  end: Int32Array
}

/** Growable output for a view: text in chunks, offsets in typed arrays. */
class ViewBuilder {
  private chunks: string[] = []
  private len = 0
  start: Int32Array
  end: Int32Array
  constructor(capacity: number) {
    this.start = new Int32Array(Math.max(16, capacity))
    this.end = new Int32Array(Math.max(16, capacity))
  }
  private grow(need: number) {
    if (this.len + need <= this.start.length) return
    const cap = Math.max(this.start.length * 2, this.len + need)
    const s = new Int32Array(cap); s.set(this.start); this.start = s
    const e = new Int32Array(cap); e.set(this.end); this.end = e
  }
  /** `s` replaces orig[a..b) (every char of s maps to the whole range). */
  emit(s: string, a: number, b: number) {
    this.grow(s.length)
    for (let k = 0; k < s.length; k++) { this.start[this.len] = a; this.end[this.len] = b; this.len++ }
    this.chunks.push(s)
  }
  /** Copy `src[a..b)` unchanged, where `src[k]` maps to `[mapA(k), mapB(k))`. */
  copy(src: string, a: number, b: number, from?: View) {
    if (b <= a) return
    this.grow(b - a)
    const identity = !from || from.start.length === 0
    for (let k = a; k < b; k++) {
      this.start[this.len] = identity ? k : from!.start[k]
      this.end[this.len] = identity ? k + 1 : from!.end[k]
      this.len++
    }
    this.chunks.push(src.slice(a, b))
  }
  view(): View {
    return { text: this.chunks.join(''), start: this.start.subarray(0, this.len), end: this.end.subarray(0, this.len) }
  }
}

/** Latin look-alikes NFKC does not fold (Cyrillic, Greek). */
const LOOKALIKES: Record<string, string> = {
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'У': 'Y',
  'Ѕ': 'S', 'І': 'I', 'Ј': 'J', 'Ԛ': 'Q', 'Ԝ': 'W',
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd',
  'һ': 'h', 'ӏ': 'l', 'ԛ': 'q', 'ԝ': 'w', 'ү': 'y', 'ѵ': 'v',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P',
  'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
  'ο': 'o', 'ν': 'v', 'ι': 'i', 'κ': 'k', 'ρ': 'p', 'υ': 'u', 'χ': 'x', 'α': 'a',
}

const NEEDS_NORMALIZE = /[^\x00-\x7f]|%[0-9A-Fa-f]{2}|\\(?:u[0-9A-Fa-f]{4}|[nrt"/\\])/
const JSON_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '/': '/', '\\': '\\' }

function isHex(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
}

/** Null when the matching copy would equal the input (plain ASCII, nothing encoded). */
function normalizedView(src: string): View | null {
  if (!NEEDS_NORMALIZE.test(src)) return null
  const vb = new ViewBuilder(src.length + 64)
  const n = src.length
  let plainFrom = 0 // start of the pending run of unchanged ASCII
  let i = 0
  const flush = (to: number) => { vb.copy(src, plainFrom, to) }
  while (i < n) {
    const c = src.charCodeAt(i)
    if (c === 37 /* % */ && i + 2 < n && isHex(src.charCodeAt(i + 1)) && isHex(src.charCodeAt(i + 2))) {
      const v = parseInt(src.slice(i + 1, i + 3), 16)
      if (v >= 0x20 && v < 0x7f) { flush(i); vb.emit(String.fromCharCode(v), i, i + 3); i += 3; plainFrom = i; continue }
    }
    if (c === 92 /* \ */ && i + 1 < n) {
      const nx = src[i + 1]
      if (nx === 'u' && i + 5 < n && /^[0-9A-Fa-f]{4}$/.test(src.slice(i + 2, i + 6))) {
        flush(i); vb.emit(foldChar(String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16))), i, i + 6); i += 6; plainFrom = i; continue
      }
      const esc = JSON_ESCAPES[nx]
      if (esc !== undefined) { flush(i); vb.emit(esc, i, i + 2); i += 2; plainFrom = i; continue }
    }
    if (c < 0x80) { i += 1; continue }
    const cp = src.codePointAt(i)!
    const w = cp > 0xffff ? 2 : 1
    flush(i)
    vb.emit(foldChar(String.fromCodePoint(cp)), i, i + w)
    i += w
    plainFrom = i
  }
  flush(n)
  return vb.view()
}

function foldChar(ch: string): string {
  return LOOKALIKES[ch] ?? foldConfusables(ch)
}

const TOKEN = 'A-Za-z0-9_\\-.+/='
/** A token run (≥ 8) that ends a line, continued by lines that are nothing but token characters. */
const LINE_JOIN = new RegExp(`(?<![${TOKEN}])[${TOKEN}]{8,}(?:[ \\t]*\\r?\\n[ \\t]*[${TOKEN}]{4,}(?=[ \\t]*(?:\\r?\\n|$)))+`, 'g')
/** A known key prefix whose first chunk is too short to be a whole key, continued by token chunks over spaces. */
const KEY_PREFIX = '(?:sk-|sk_|rk_|gh[pousr]_|github_pat_|xox[abposre]-|AKIA|ASIA|AIza|eyJ|cc_live_|sb_secret_|opi_|mci_|ccs_|ccb_)'
const SPACE_JOIN = new RegExp(`(?<![A-Za-z0-9_])${KEY_PREFIX}[${TOKEN}]{0,16}(?![${TOKEN}])(?:[ \\t]+[${TOKEN}]{4,}){1,8}`, 'g')

/** Drop the whitespace inside every join candidate. Null when there is none. */
function joinedView(base: View): View | null {
  const text = base.text
  const drops: number[] = []
  for (const re of [LINE_JOIN, SPACE_JOIN]) {
    for (const m of text.matchAll(re)) {
      for (let k = m.index!; k < m.index! + m[0].length; k++) {
        const ch = text.charCodeAt(k)
        if (ch === 32 || ch === 9 || ch === 10 || ch === 13) drops.push(k)
      }
    }
  }
  if (!drops.length) return null
  drops.sort((x, y) => x - y)
  const vb = new ViewBuilder(text.length)
  let at = 0
  for (const k of drops) {
    if (k < at) continue // the two joins overlapped
    vb.copy(text, at, k, base)
    at = k + 1
  }
  vb.copy(text, at, text.length, base)
  return vb.view()
}

/** The input itself; empty offset arrays mean "offset k is k". */
function identityView(src: string): View {
  return { text: src, start: new Int32Array(0), end: new Int32Array(0) }
}

// ── detection ──────────────────────────────────────────────────────────────

interface Span {
  start: number
  end: number
  name: string
}

/** The part of `m` that `r` replaced: strip the common prefix and suffix. */
function replacedSpan(m: string, r: string): [number, number] {
  let p = 0
  const max = Math.min(m.length, r.length)
  while (p < max && m.charCodeAt(p) === r.charCodeAt(p)) p++
  let s = 0
  while (s < max - p && m.charCodeAt(m.length - 1 - s) === r.charCodeAt(r.length - 1 - s)) s++
  return [p, m.length - s]
}

/**
 * A rule can only match text that contains its anchor word, so the costly
 * ones are skipped outright when it is absent (a necessary condition, never a
 * filter on what matches).
 */
const ANCHOR: Record<string, RegExp> = {
  ASSIGNMENT: /pass|pwd|secret|token|key/i,
  CONN_PASSWORD: /:\/\//,
  BEARER: /bearer|basic|token/i,
  ENV_ASSIGNMENT: /KEY|TOKEN|SECRET|PASS|PRIVATE|CREDENTIAL|DSN|SALT|COOKIE|AUTH/,
  SECRET_HEADER: /x-|api-key/i,
  EMAIL: /@/,
}

function runRule(text: string, rule: LogRule, spans: Span[]): void {
  const anchor = ANCHOR[rule.family]
  if (anchor && !anchor.test(text)) return
  rule.re.lastIndex = 0
  for (const match of text.matchAll(rule.re)) {
    const m = match[0]
    if (!m || m.startsWith('[REDACTED')) continue
    const at = match.index!
    if (!rule.replace) { spans.push({ start: at, end: at + m.length, name: rule.family }); continue }
    const groups = match.slice(1).map(g => (typeof g === 'string' ? g : ''))
    const r = rule.replace(m, ...groups)
    if (r === null) continue
    const [a, b] = replacedSpan(m, r)
    if (b > a) spans.push({ start: at + a, end: at + b, name: rule.family })
  }
}

function detect(text: string, opts: Required<LogRedactOptions>, encoded: boolean): Span[] {
  const spans: Span[] = findKnownSecretSpans(text, { encoded })
  for (const rule of PATTERN_RULES) runRule(text, rule, spans)
  for (const rule of LOG_RULES) runRule(text, rule, spans)
  if (opts.emails === 'mask') runRule(text, EMAIL_RULE, spans)
  return spans
}

function mapSpan(view: View, s: Span): Span {
  if (view.start.length === 0) return s
  return { start: view.start[s.start], end: view.end[s.end - 1], name: s.name }
}

const MARKER = /\[REDACTED(?::[A-Za-z0-9_.-]+)?\]/g

/** Every span to cut in `src`, merged, outside existing markers. */
function findSpans(src: string, opts: Required<LogRedactOptions>): Span[] {
  const all: Span[] = []
  const plain = identityView(src)
  for (const s of detect(src, opts, true)) all.push(s)
  const norm = normalizedView(src)
  if (norm) for (const s of detect(norm.text, opts, false)) all.push(mapSpan(norm, s))
  const joined = joinedView(norm ?? plain)
  if (joined) for (const s of detect(joined.text, opts, true)) all.push(mapSpan(joined, s))
  if (!all.length) return []

  const markers: Array<[number, number]> = []
  for (const m of src.matchAll(MARKER)) markers.push([m.index!, m.index! + m[0].length])
  const insideMarker = (s: Span) => markers.some(([a, b]) => s.start >= a && s.end <= b)

  const sorted = all.filter(s => s.end > s.start && !insideMarker(s)).sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Span[] = []
  for (const s of sorted) {
    const last = merged[merged.length - 1]
    if (last && s.start < last.end) { if (s.end > last.end) last.end = s.end; continue }
    merged.push({ ...s })
  }
  return merged
}

function cut(src: string, spans: Span[]): string {
  const parts: string[] = []
  let at = 0
  for (const s of spans) {
    parts.push(src.slice(at, s.start), `[REDACTED:${s.name}]`)
    at = s.end
  }
  parts.push(src.slice(at))
  return parts.join('')
}

/**
 * Redact one string for the event log. Throws `LogRedactionError` when it
 * cannot; the caller must then refuse the write.
 */
export function redactForLog(text: string, options: LogRedactOptions = {}): LogRedactResult {
  if (typeof text !== 'string') throw new LogRedactionError('not_text', `expected a string, got ${text === null ? 'null' : typeof text}`)
  if (text.length > LOG_REDACT_MAX_CHARS) throw new LogRedactionError('too_large', `input is ${text.length} characters, over the ${LOG_REDACT_MAX_CHARS} limit`)
  if (text.length < 4) return { text, count: 0 }
  const opts: Required<LogRedactOptions> = { emails: options.emails === 'keep' ? 'keep' : 'mask' }
  let out = text
  let count = 0
  try {
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const spans = findSpans(out, opts)
      if (!spans.length) return { text: out, count }
      count += spans.length
      out = cut(out, spans)
    }
  } catch (err) {
    if (err instanceof LogRedactionError) throw err
    throw new LogRedactionError('internal', (err as Error)?.name ?? 'error')
  }
  throw new LogRedactionError('residual', `a detector still matched after ${MAX_PASSES} passes`)
}

// ── structured values (event meta) ─────────────────────────────────────────

/**
 * A field whose NAME says its value is a credential: the whole string value is
 * replaced, whatever it looks like. Compared on the lower-cased name with
 * separators removed (`x-api-key` → `xapikey`).
 */
const SECRET_FIELD_EXACT = new Set([
  'password', 'passwd', 'pwd', 'passphrase', 'secret', 'token', 'apikey', 'xapikey', 'accesskey', 'privatekey',
  'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'credential', 'credentials', 'signature', 'sig', 'dsn',
])
const SECRET_FIELD_SUFFIX = /(?:token|secret|password|passwd|apikey|privatekey|accesskey|secretkey|signingkey|credentials?)$/

export function isSecretFieldName(name: string): boolean {
  const k = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return SECRET_FIELD_EXACT.has(k) || SECRET_FIELD_SUFFIX.test(k)
}

const MAX_DEPTH = 64

/**
 * Redact every string (and object key) inside a JSON-shaped value. Returns a
 * new value; the input is not modified. A value that cannot be represented as
 * JSON (function, symbol, bigint, a cycle, too deep) is refused.
 */
export function redactJsonForLog(value: unknown, options: LogRedactOptions = {}): { value: unknown; count: number } {
  let count = 0
  const seen = new Set<object>()
  const walk = (v: unknown, depth: number, fieldName: string | null): unknown => {
    if (depth > MAX_DEPTH) throw new LogRedactionError('unserializable', `nested deeper than ${MAX_DEPTH}`)
    if (v === null || typeof v === 'number' || typeof v === 'boolean') return v
    if (typeof v === 'string') {
      if (fieldName && isSecretFieldName(fieldName) && v.length >= 4 && !PLACEHOLDER.test(v) && !/^[\d.]+$/.test(v)) {
        count++
        return `[REDACTED:SECRET_FIELD]`
      }
      const r = redactForLog(v, options)
      count += r.count
      return r.text
    }
    if (typeof v === 'undefined') return undefined
    if (typeof v !== 'object') throw new LogRedactionError('unserializable', `a ${typeof v} value`)
    const asJson = (v as { toJSON?: () => unknown }).toJSON
    if (typeof asJson === 'function') return walk(asJson.call(v), depth + 1, fieldName)
    if (seen.has(v)) throw new LogRedactionError('unserializable', 'a circular reference')
    seen.add(v)
    try {
      if (Array.isArray(v)) return v.map(x => { const w = walk(x, depth + 1, fieldName); return w === undefined ? null : w })
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) {
        const w = walk(x, depth + 1, k)
        if (w === undefined) continue
        const rk = redactForLog(k, options)
        count += rk.count
        out[rk.text] = w
      }
      return out
    } finally {
      seen.delete(v)
    }
  }
  return { value: walk(value, 0, null), count }
}

// ── one event ──────────────────────────────────────────────────────────────

/** The text fields of an event row. Structural fields (uid, kind, ids, times) are never touched. */
export interface LoggableEventText {
  title?: string | null
  body?: string | null
  raw_ref?: string | null
  /** An object, or a JSON string (it is parsed, redacted and re-serialized). */
  meta?: unknown
}

export type RedactedEvent<T> = Omit<T, 'meta'> & { meta: string; redactions: number }

/**
 * Redact one event before it is inserted: title, body, raw_ref and every
 * string in meta. `meta` comes back as a JSON string ready for the column.
 * Throws `LogRedactionError` if any field cannot be redacted — the writer
 * must then insert nothing (call it for EVERY event of a batch before the
 * transaction writes the first row).
 */
export function redactEventForLog<T extends LoggableEventText>(event: T, options: LogRedactOptions = {}): RedactedEvent<T> {
  let redactions = 0
  const text = (v: string | null | undefined): string | null | undefined => {
    if (v === null || v === undefined) return v
    const r = redactForLog(v, options)
    redactions += r.count
    return r.text
  }
  let metaValue: unknown = event.meta ?? {}
  if (typeof metaValue === 'string') {
    try {
      metaValue = JSON.parse(metaValue)
    } catch {
      throw new LogRedactionError('unserializable', 'meta is not valid JSON')
    }
  }
  const meta = redactJsonForLog(metaValue, options)
  redactions += meta.count
  const out = { ...event } as Record<string, unknown>
  if ('title' in event) out.title = text(event.title)
  if ('body' in event) out.body = text(event.body)
  if ('raw_ref' in event) out.raw_ref = text(event.raw_ref)
  out.meta = JSON.stringify(meta.value ?? {})
  out.redactions = redactions
  return out as RedactedEvent<T>
}
