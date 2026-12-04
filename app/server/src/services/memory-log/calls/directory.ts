/**
 * Settings and the domain directory the call rules read (obj 902184, §6).
 * Everything is read at point of use; nothing here writes.
 *
 * | setting                                        | meaning                                               |
 * |------------------------------------------------|-------------------------------------------------------|
 * | `memory_call_ingest_enabled` (env `CC_MEMORY_CALL_INGEST_ENABLED` wins) | '1' = calls may be written to the log. No row = OFF. |
 * | `memory_internal_email_domains`                | comma list of the install's own email domains. Empty = the domains of users' emails (free-mail domains left out). |
 * | `memory_client_domains`, `memory_client_domains:<ws>` | comma lists of client email domains, install-wide and per workspace. |
 * | `memory_call_visibility:<type>`, `memory_call_visibility:<ws>:<type>` | `workspace` (default) or `restricted`, per meeting type (§12). The stricter of this and the caller's request wins. |
 * | `memory_granola_workspace_map`                 | JSON `{ "<classifier workspace>": "<board workspace slug>" }` for the Granola poller. |
 *
 * Client signals besides the settings: contacts tagged `client` / `customer` (their
 * email domain and company). They only decide the meeting TYPE; they never move a
 * call between workspaces. (Loops are not read: a loop's party is a free-text name
 * with no domain, and reading loops migrates loop files, a write ingest must not do.)
 */
import type Database from 'better-sqlite3'
import { readSetting } from '../../../lib/install-defaults.js'
import type { CallVisibility, MeetingType } from '../../../../../shared/memory-log.js'
import { FREE_MAIL_DOMAINS, emailDomain, type CallDirectory } from './classify.js'

export const CALL_INGEST_SETTING = 'memory_call_ingest_enabled'
export const INTERNAL_DOMAINS_SETTING = 'memory_internal_email_domains'
export const CLIENT_DOMAINS_SETTING = 'memory_client_domains'
export const CALL_VISIBILITY_SETTING = 'memory_call_visibility'
export const GRANOLA_WORKSPACE_MAP_SETTING = 'memory_granola_workspace_map'

/** True when calls may be written to the event log (§13: off until an operator turns it on). */
export function callIngestEnabled(db?: Database.Database): boolean {
  const env = (process.env.CC_MEMORY_CALL_INGEST_ENABLED || '').trim()
  if (env) return env === '1'
  return readSetting(CALL_INGEST_SETTING, db) === '1'
}

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

export function parseDomainList(raw: string | undefined | null): string[] {
  if (!raw) return []
  return [...new Set(raw.split(/[\s,;]+/).map(d => d.trim().toLowerCase().replace(/^@/, '')).filter(d => DOMAIN_RE.test(d)))]
}

function tagsOf(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string').map(t => t.toLowerCase()) : []
  } catch {
    return raw.split(',').map(t => t.trim().toLowerCase())
  }
}

const CLIENT_TAGS = new Set(['client', 'customer', 'clients', 'customers'])

/**
 * Build the directory for one workspace from settings, users and contacts.
 * Any source that cannot be read is skipped (a missing table must not stop ingest).
 */
export function buildCallDirectory(db: Database.Database, workspace: string): CallDirectory {
  const internal = new Set(parseDomainList(readSetting(INTERNAL_DOMAINS_SETTING, db)))
  if (internal.size === 0) {
    try {
      for (const r of db.prepare(`SELECT email FROM users WHERE email IS NOT NULL AND email != ''`).all() as Array<{ email: string }>) {
        const d = emailDomain(r.email)
        if (d && !FREE_MAIL_DOMAINS.has(d)) internal.add(d)
      }
    } catch { /* no users.email column on a very old DB */ }
  }
  const clientDomains = new Set([
    ...parseDomainList(readSetting(CLIENT_DOMAINS_SETTING, db)),
    ...parseDomainList(readSetting(`${CLIENT_DOMAINS_SETTING}:${workspace}`, db)),
  ])
  const clientCompanies = new Set<string>()
  const companyNames = new Map<string, string>()
  try {
    const rows = db.prepare(
      `SELECT email, company, tags FROM contacts_index WHERE (workspace = ? OR workspace IS NULL) AND email IS NOT NULL`,
    ).all(workspace) as Array<{ email: string; company: string | null; tags: string }>
    for (const r of rows) {
      const d = emailDomain(r.email)
      if (!d || FREE_MAIL_DOMAINS.has(d)) continue
      const company = (r.company ?? '').trim()
      if (company && !companyNames.has(d)) companyNames.set(d, company)
      if (tagsOf(r.tags).some(t => CLIENT_TAGS.has(t))) {
        clientDomains.add(d)
        if (company) clientCompanies.add(company.toLowerCase())
      }
    }
  } catch { /* contacts_index not present */ }
  for (const d of internal) clientDomains.delete(d)
  return { internalDomains: internal, clientDomains, clientCompanies, companyNames }
}

/** The visibility the workspace setting gives a meeting type (`workspace` unless set to `restricted`). */
export function visibilityForType(db: Database.Database, workspace: string, type: MeetingType): CallVisibility {
  const v = (readSetting(`${CALL_VISIBILITY_SETTING}:${workspace}:${type}`, db) ?? readSetting(`${CALL_VISIBILITY_SETTING}:${type}`, db) ?? '').trim()
  return v === 'restricted' ? 'restricted' : 'workspace'
}

/** The stricter of two visibilities: a caller can tighten the setting, never loosen it. */
export function stricterVisibility(a: CallVisibility | undefined, b: CallVisibility): CallVisibility {
  return a === 'restricted' || b === 'restricted' ? 'restricted' : 'workspace'
}

/** The Granola classifier's workspace name → a board workspace slug, from the map setting. */
export function granolaWorkspaceMap(db: Database.Database): Record<string, string> {
  const raw = readSetting(GRANOLA_WORKSPACE_MAP_SETTING, db)
  if (!raw) return {}
  try {
    const v = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, string> = {}
    for (const [k, x] of Object.entries(v)) if (typeof x === 'string' && x.trim()) out[k] = x.trim()
    return out
  } catch {
    return {}
  }
}
