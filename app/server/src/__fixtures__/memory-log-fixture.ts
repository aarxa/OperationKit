/**
 * Shared fixture for the memory search tests (obj 902183). Two workspaces, so
 * every test can prove a hit from the OTHER one never comes back.
 *
 *   alpha  card 101: card.status + session.end ("neon"), 3 more neon events for paging
 *          card 102: activity.blocker ("zebra deploy lock", also says neon)
 *          no card : setting.changed ("neon switch")
 *          call 1  : workspace-visible, linked to card 101, company acme.com ("neon pricing")
 *          call 2  : workspace-visible, NOT linked to any card ("neon roadmap")
 *          restricted call (alpha.restricted.db): "neon merger"
 *   beta   card 201: card.status ("neon zanzibar") — the cross-workspace marker
 *
 * Every value is a placeholder; nothing here is a real credential.
 */
import { appendCall, appendEvents } from '../services/memory-log/store.js'
import type { MemoryEventInput } from '../../../shared/memory-log.js'

export const WS_A = 'alpha'
export const WS_B = 'beta'
export const CROSS_MARKER = 'zanzibar'

let n = 0
const ev = (over: Partial<MemoryEventInput>): MemoryEventInput => ({
  uid: `fixture:${++n}`,
  occurred_at: '2026-12-01T10:00:00Z',
  kind: 'card.status',
  actor_type: 'system',
  title: '',
  body: '',
  ...over,
})

export interface MemoryFixture {
  /** event ids in alpha */
  a101Status: number
  a101End: number
  a102Blocker: number
  aSetting: number
  /** event ids in beta */
  b201: number
  callLinked: number
  callUnlinked: number
  callRestricted: number
}

export function seedMemoryFixture(): MemoryFixture {
  const [s1, s2, , , , b1, st] = appendEvents(WS_A, [
    ev({ card_id: 101, session_id: 'cc-101-1', occurred_at: '2026-12-01T10:00:00Z', title: 'Card moved to review', body: 'Neon stays off until a person turns it on', meta: { from: 'working', to: 'review' } }),
    ev({ kind: 'session.end', actor_type: 'worker', card_id: 101, session_id: 'cc-101-1', occurred_at: '2026-12-01T10:05:00Z', title: 'Session ended', body: 'Summary: neon setting checked, PR 988 opened' }),
    ev({ kind: 'session.assistant', actor_type: 'worker', card_id: 101, session_id: 'cc-101-1', occurred_at: '2026-12-01T10:01:00Z', title: 'step', body: 'looking at neon config' }),
    ev({ kind: 'session.assistant', actor_type: 'worker', card_id: 101, session_id: 'cc-101-1', occurred_at: '2026-12-01T10:02:00Z', title: 'step', body: 'neon config read' }),
    ev({ kind: 'session.assistant', actor_type: 'worker', card_id: 101, session_id: 'cc-101-1', occurred_at: '2026-12-01T10:03:00Z', title: 'step', body: 'neon check done' }),
    ev({ kind: 'activity.blocker', actor_type: 'worker', card_id: 102, occurred_at: '2026-12-02T09:00:00Z', title: 'Blocked', body: 'zebra deploy lock held; neon unrelated' }),
    ev({ kind: 'setting.changed', actor_type: 'person', actor: '1', occurred_at: '2026-12-02T11:00:00Z', title: 'neon switch changed', meta: { name: 'neon', from: '0', to: '1' } }),
  ])
  const [b] = appendEvents(WS_B, [
    ev({ card_id: 201, occurred_at: '2026-12-03T10:00:00Z', title: 'Card moved', body: `neon ${CROSS_MARKER} beta only` }),
  ])
  const linked = appendCall(WS_A, {
    uid: 'upload:linked', source: 'upload', title: 'Acme weekly', started_at: '2026-12-01T15:00:00Z', meeting_type: 'client',
    company: 'Acme', company_key: 'acme.com', ingested_by: 'test',
    segments: [
      { seq: 0, speaker: 'Dana', side: 'external', start: '2026-12-01T15:00:05Z', text: 'Hello everyone' },
      { seq: 1, speaker: 'Dana', side: 'external', start: '2026-12-01T15:14:32Z', text: 'We discussed the neon pricing again' },
    ],
    links: { card_ids: [101] },
  })
  const unlinked = appendCall(WS_A, {
    uid: 'upload:unlinked', source: 'upload', title: 'Internal sync', started_at: '2026-12-02T15:00:00Z', meeting_type: 'internal',
    ingested_by: 'test', segments: [{ seq: 0, speaker: 'Sam', text: 'neon roadmap for next quarter' }],
  })
  const restricted = appendCall(WS_A, {
    uid: 'upload:restricted', source: 'upload', title: 'Board call', started_at: '2026-12-02T16:00:00Z', meeting_type: 'prospect',
    visibility: 'restricted', ingested_by: 'test', segments: [{ seq: 0, speaker: 'Lee', text: 'neon merger is confidential' }],
  })
  return {
    a101Status: s1.id, a101End: s2.id, a102Blocker: b1.id, aSetting: st.id, b201: b.id,
    callLinked: linked.call_id, callUnlinked: unlinked.call_id, callRestricted: restricted.call_id,
  }
}
