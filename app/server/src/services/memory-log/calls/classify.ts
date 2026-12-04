/**
 * Call metadata rules (obj 902184, docs/design/EVENT-LOG-MEMORY.md §6 "Workspace,
 * meeting type and company"). Pure functions: no database, no network, no model.
 *
 *   meeting type   every attendee with an email on the install's own domains → internal;
 *                  an external attendee whose domain (or company) is a known client → client;
 *                  any other external attendee → prospect; no attendee email at all → unknown.
 *   company        the most common external email domain (free-mail domains never name a
 *                  company), shown with the display name the contacts directory gives it.
 *   sides          an attendee is internal when their domain is the install's, external when
 *                  they have any other address; a segment takes its speaker's side.
 *   card refs      card numbers said or typed in the transcript ("#902150", "card 902150").
 *
 * The directory (which domains are ours, which are clients) is built from the
 * database by `directory.ts`; tests pass one in.
 */
import type { MeetingType } from '../../../../../shared/memory-log.js'

export interface CallDirectory {
  /** The install's own email domains (lower case). */
  internalDomains: ReadonlySet<string>
  /** Email domains of known clients (lower case). */
  clientDomains: ReadonlySet<string>
  /** Company names of known clients (lower case). */
  clientCompanies: ReadonlySet<string>
  /** Domain → display name, from contacts. */
  companyNames: ReadonlyMap<string, string>
}

export const EMPTY_DIRECTORY: CallDirectory = {
  internalDomains: new Set(),
  clientDomains: new Set(),
  clientCompanies: new Set(),
  companyNames: new Map(),
}

export interface CallAttendee {
  name?: string
  email?: string
  side?: 'internal' | 'external'
  speaker_labels?: string[]
}

/** Personal mail providers: an address there says nothing about a company. */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.net', 'mail.com',
  'zoho.com', 'yandex.com', 'fastmail.com', 'hey.com',
])

const EMAIL_RE = /^[^\s@<>]{1,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i

/** The lower-cased domain of an address, or null when it is not one. */
export function emailDomain(email: unknown): string | null {
  if (typeof email !== 'string') return null
  const m = EMAIL_RE.exec(email.trim())
  return m ? m[1].toLowerCase() : null
}

/** True when `domain` is `base` or a subdomain of it (mail.acme.com counts as acme.com). */
function domainIn(domain: string, set: ReadonlySet<string>): boolean {
  if (set.has(domain)) return true
  for (const d of set) if (domain.endsWith(`.${d}`)) return true
  return false
}

export function isInternalDomain(domain: string | null, dir: CallDirectory): boolean {
  return !!domain && domainIn(domain, dir.internalDomains)
}

/** Fill in each attendee's side from their address (a side the source gave is kept when there is no address). */
export function classifyAttendees(attendees: readonly CallAttendee[], dir: CallDirectory): CallAttendee[] {
  return attendees.map(a => {
    const domain = emailDomain(a.email)
    const out: CallAttendee = { ...a }
    if (domain) out.side = isInternalDomain(domain, dir) ? 'internal' : 'external'
    return out
  })
}

/** The company of a call: the most common external, non-free-mail domain (first seen wins a tie). */
export function companyFor(attendees: readonly CallAttendee[], dir: CallDirectory): { company: string | null; company_key: string | null } {
  const counts = new Map<string, number>()
  for (const a of attendees) {
    const d = emailDomain(a.email)
    if (!d || isInternalDomain(d, dir) || FREE_MAIL_DOMAINS.has(d)) continue
    counts.set(d, (counts.get(d) ?? 0) + 1)
  }
  let best: string | null = null
  for (const [d, n] of counts) if (best === null || n > (counts.get(best) ?? 0)) best = d
  if (!best) return { company: null, company_key: null }
  return { company: dir.companyNames.get(best) ?? displayFromDomain(best), company_key: best }
}

/** "acme-corp.co.uk" → "Acme Corp" when contacts have no name for it. */
export function displayFromDomain(domain: string): string {
  const parts = domain.split('.')
  // Drop the public suffix (one label, or two for co.uk-style suffixes).
  const twoPart = parts.length >= 3 && parts[parts.length - 2].length <= 3 && parts[parts.length - 1].length === 2
  const label = parts[parts.length - (twoPart ? 3 : 2)] ?? parts[0]
  return label.split(/[-_]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ')
}

/**
 * The meeting type by rules (§6). `company` is the call's company (used to match
 * known client companies when a domain does not).
 */
export function meetingTypeFor(attendees: readonly CallAttendee[], dir: CallDirectory, company?: string | null): MeetingType {
  const withMail = attendees.filter(a => emailDomain(a.email))
  if (withMail.length === 0) return 'unknown'
  const external = withMail.filter(a => !isInternalDomain(emailDomain(a.email), dir))
  if (external.length === 0) return 'internal'
  for (const a of external) {
    const d = emailDomain(a.email)!
    if (domainIn(d, dir.clientDomains)) return 'client'
  }
  if (company && dir.clientCompanies.has(company.trim().toLowerCase())) return 'client'
  return 'prospect'
}

// ── Card references ─────────────────────────────────────────────────────────

/** "#902150", "card 902150", "card #902150", "obj 902150", "objective 902150". 3-9 digits. */
const CARD_REF_RE = /(?:^|[^\w&/])#(\d{3,9})\b|\b(?:card|obj|objective)\s*#?\s*(\d{3,9})\b/gi
export const MAX_CARD_REFS = 20

/** Card numbers named in some text, in first-seen order (at most MAX_CARD_REFS). */
export function extractCardRefs(text: string): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  if (!text) return out
  for (const m of text.matchAll(CARD_REF_RE)) {
    const n = Number(m[1] ?? m[2])
    if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue
    seen.add(n)
    out.push(n)
    if (out.length >= MAX_CARD_REFS) break
  }
  return out
}

// ── Speakers ────────────────────────────────────────────────────────────────

/** The attendee a speaker name refers to (same name, case-insensitive, or a listed speaker label). */
export function attendeeForSpeaker(speaker: string | null | undefined, attendees: readonly CallAttendee[]): CallAttendee | null {
  const s = (speaker ?? '').trim().toLowerCase()
  if (!s) return null
  for (const a of attendees) {
    if ((a.name ?? '').trim().toLowerCase() === s) return a
    if ((a.speaker_labels ?? []).some(l => l.trim().toLowerCase() === s)) return a
  }
  return null
}
