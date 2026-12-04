// Calls (obj 902184) — served at /knowledge/calls, opened from the Context page.
// Meetings and phone calls in one workspace's memory: the list, adding a transcript
// file, and (admins) the intake tokens and the calls waiting for a workspace.
// Server: app/server/src/routes/memory-calls.ts. The data source is injectable for tests.
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  Alert, Badge, Button, Card, CardBody, CardHeader, CopyButton, EmptyState, Field, Input, PageContainer, PageHeader, Skeleton,
} from '../ui'
import { Select } from '../ui/Select'
import { useAuth } from '../../context/AuthContext'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import {
  MEETING_TYPE_LABEL, SOURCE_LABEL, callsApi,
  type ApiError, type CallRow, type CallsApi, type IntakeToken, type UnsortedCall,
} from '../../lib/calls'

export interface CallsPageProps {
  workspace: string
  /** Tests inject a fake data source. */
  api?: CallsApi
  /** Tests set the role without an auth provider. */
  isAdmin?: boolean
}

export function CallsPage({ workspace, api, isAdmin }: CallsPageProps) {
  const { user } = useAuth()
  return <CallsView workspace={workspace} api={api ?? callsApi} isAdmin={isAdmin ?? user?.role === 'admin'} />
}

const fmtDate = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

const TYPE_TONE: Record<CallRow['meeting_type'], 'info' | 'accent' | 'amber' | 'neutral'> = {
  internal: 'info', client: 'accent', prospect: 'amber', unknown: 'neutral',
}

function CallsView({ workspace, api, isAdmin }: { workspace: string; api: CallsApi; isAdmin: boolean }) {
  const { slugs, labelOf } = useWorkspaces()
  const [picked, setPicked] = useState('')
  const fixed = workspace && workspace !== 'all' ? workspace : ''
  const ws = fixed || picked || slugs[0] || ''

  const [calls, setCalls] = useState<CallRow[] | null>(null)
  const [ingestOn, setIngestOn] = useState(true)
  const [listErr, setListErr] = useState<ApiError | null>(null)

  const reload = useCallback(async () => {
    if (!ws) return
    const r = await api.list(ws)
    if (r.ok) { setCalls(r.data.calls); setIngestOn(r.data.ingest_enabled); setListErr(null) } else { setCalls([]); setListErr(r.err) }
  }, [api, ws])

  useEffect(() => { setCalls(null); void reload() }, [reload])

  const picker = !fixed && slugs.length > 1 ? (
    <Select aria-label="Workspace" value={ws} onChange={setPicked} options={slugs.map(s => ({ value: s, label: labelOf(s) }))} />
  ) : null

  return (
    <PageContainer>
      <PageHeader
        title="Calls"
        breadcrumbs={[{ label: 'Context', href: '/knowledge' }, { label: 'Calls' }]}
        description="Meetings and phone calls in this workspace's memory. Every spoken turn is searchable, with who said it and when."
        actions={picker}
      />
      {!ingestOn && (
        <Alert tone="amber" title="Adding calls is off">
          An admin turns it on with the setting memory_call_ingest_enabled. Calls already saved stay searchable.
        </Alert>
      )}
      <div className="grid gap-4">
        <UploadCard api={api} workspace={ws} disabled={!ingestOn || !ws} onDone={reload} />
        <Card>
          <CardHeader title="Recent calls" />
          <CardBody>
            {listErr ? (
              <Alert tone={listErr.code === 'memory_tools_disabled' ? 'amber' : 'alarm'} title="Calls could not be listed">{listErr.error}</Alert>
            ) : calls === null ? (
              <Skeleton className="h-24 w-full" />
            ) : calls.length === 0 ? (
              <EmptyState compact title="No calls yet" description="Add a transcript above, or connect Granola, Supercut or a phone provider with an intake token." />
            ) : (
              <ul className="divide-y divide-line-soft" aria-label="Calls">
                {calls.map(c => <CallItem key={c.ref} call={c} />)}
              </ul>
            )}
          </CardBody>
        </Card>
        {isAdmin && ws && <TokensCard api={api} workspace={ws} />}
        {isAdmin && <UnsortedCard api={api} slugs={slugs} labelOf={labelOf} onAssigned={reload} />}
      </div>
    </PageContainer>
  )
}

function CallItem({ call }: { call: CallRow }) {
  const link = call.recording_url || call.source_url
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
      <span className="min-w-0 flex-1 truncate font-medium text-fg-0">{call.title}</span>
      <Badge tone={TYPE_TONE[call.meeting_type]}>{MEETING_TYPE_LABEL[call.meeting_type]}</Badge>
      <Badge>{SOURCE_LABEL[call.source] ?? call.source}</Badge>
      {call.visibility === 'restricted' && <Badge tone="alarm">Restricted</Badge>}
      <span className="text-xs text-fg-3">{call.company ? `${call.company} · ` : ''}{fmtDate(call.started_at)} · {call.segment_count} turns · {call.ref}</span>
      {link && (
        <a href={link} target="_blank" rel="noreferrer noopener" className="text-xs text-accent hover:underline">
          {call.recording_url ? 'Recording' : 'Source'}
        </a>
      )}
    </li>
  )
}

function UploadCard({ api, workspace, disabled, onDone }: { api: CallsApi; workspace: string; disabled: boolean; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  const [when, setWhen] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ tone: 'verify' | 'alarm' | 'info'; text: string } | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!file) return
    setBusy(true)
    setMsg(null)
    const r = await api.upload(workspace, file, { title: title.trim() || undefined, started_at: when || undefined })
    setBusy(false)
    if (!r.ok) { setMsg({ tone: 'alarm', text: r.err.error }); return }
    const results = r.data.results ?? []
    const added = results.filter(x => x.ok && x.outcome === 'ingested').length
    const dupes = results.filter(x => x.ok && x.outcome === 'duplicate').length
    const failed = results.find(x => !x.ok)
    setMsg(failed ? { tone: 'alarm', text: failed.error ?? 'The file could not be added' }
      : added ? { tone: 'verify', text: added === 1 ? 'Call added.' : `${added} calls added.` }
        : { tone: 'info', text: dupes ? 'This file was already added. Nothing changed.' : 'Nothing was added.' })
    if (added) { setFile(null); setTitle(''); setWhen(''); onDone() }
  }

  return (
    <Card>
      <CardHeader title="Add a transcript" />
      <CardBody>
        <form className="grid gap-3 sm:grid-cols-3" onSubmit={e => { void submit(e) }}>
          <Field label="Transcript file" hint=".vtt, .srt, .txt, .docx, .md or .json">
            <Input type="file" accept=".vtt,.srt,.txt,.docx,.md,.json" disabled={disabled} onChange={e => setFile(e.target.files?.[0] ?? null)} />
          </Field>
          <Field label="Title" optional>
            <Input value={title} onChange={e => setTitle(e.target.value)} disabled={disabled} placeholder="Weekly sync" />
          </Field>
          <Field label="When it started" optional>
            <Input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} disabled={disabled} />
          </Field>
          <div className="sm:col-span-3 flex items-center gap-3">
            <Button type="submit" variant="primary" loading={busy} disabled={disabled || !file}>Add call</Button>
            <span className="text-xs text-fg-3">Secrets and the name part of email addresses are removed before it is saved.</span>
          </div>
        </form>
        {msg && <Alert className="mt-3" tone={msg.tone}>{msg.text}</Alert>}
      </CardBody>
    </Card>
  )
}

function TokensCard({ api, workspace }: { api: CallsApi; workspace: string }) {
  const [tokens, setTokens] = useState<IntakeToken[] | null>(null)
  const [name, setName] = useState('')
  const [fresh, setFresh] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const load = useCallback(async () => {
    const r = await api.tokens(workspace)
    setTokens(r.ok ? r.data.tokens : [])
  }, [api, workspace])
  useEffect(() => { void load() }, [load])
  const live = useMemo(() => (tokens ?? []).filter(t => !t.revoked_at), [tokens])

  const create = async (e: FormEvent) => {
    e.preventDefault()
    setErr(null)
    const r = await api.createToken(workspace, name.trim())
    if (!r.ok) { setErr(r.err.error); return }
    setFresh(r.data.token)
    setName('')
    void load()
  }

  return (
    <Card>
      <CardHeader title="Intake tokens" />
      <CardBody>
        <p className="mb-3 text-sm text-fg-2">
          A token lets a phone provider, a recorder or a script add calls to this workspace only (POST /api/memory/calls, /calls/phone or /calls/upload with the header X-Intake-Token).
        </p>
        {fresh && (
          <Alert tone="verify" title="Copy this token now" className="mb-3">
            <div className="flex flex-wrap items-center gap-2"><code className="break-all font-mono text-xs">{fresh}</code><CopyButton value={fresh} size="sm" /></div>
            It is shown once and stored only as a hash.
          </Alert>
        )}
        <form className="mb-3 flex flex-wrap items-end gap-2" onSubmit={e => { void create(e) }}>
          <Field label="Name" className="min-w-[14rem] flex-1">
            <Input value={name} onChange={e => setName(e.target.value)} placeholder="Phone provider webhook" />
          </Field>
          <Button type="submit" disabled={!name.trim()}>Make token</Button>
        </form>
        {err && <Alert tone="alarm" className="mb-3">{err}</Alert>}
        {tokens === null ? <Skeleton className="h-10 w-full" /> : live.length === 0 ? (
          <p className="text-sm text-fg-3">No tokens for this workspace.</p>
        ) : (
          <ul className="divide-y divide-line-soft" aria-label="Intake tokens">
            {live.map(t => (
              <li key={t.id} className="flex items-center gap-3 py-2 text-sm">
                <span className="flex-1 text-fg-1">{t.name}</span>
                <code className="font-mono text-xs text-fg-3">{t.token_prefix}…</code>
                <span className="text-xs text-fg-3">{t.last_used_at ? `used ${fmtDate(t.last_used_at)}` : 'never used'}</span>
                <Button size="xs" variant="ghost" onClick={() => { void api.revokeToken(t.id).then(load) }}>Revoke</Button>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  )
}

function UnsortedCard({ api, slugs, labelOf, onAssigned }: { api: CallsApi; slugs: string[]; labelOf: (s: string) => string; onAssigned: () => void }) {
  const [rows, setRows] = useState<UnsortedCall[] | null>(null)
  const [target, setTarget] = useState<Record<number, string>>({})
  const [err, setErr] = useState<string | null>(null)
  const load = useCallback(async () => {
    const r = await api.unsorted()
    setRows(r.ok ? r.data.calls : [])
  }, [api])
  useEffect(() => { void load() }, [load])
  if (rows === null || rows.length === 0) return null

  const act = async (id: number, kind: 'assign' | 'dismiss') => {
    setErr(null)
    const r = kind === 'assign' ? await api.assign(id, target[id] ?? '') : await api.dismiss(id)
    if (!r.ok) { setErr(r.err.error); return }
    void load()
    if (kind === 'assign') onAssigned()
  }

  return (
    <Card>
      <CardHeader title="Calls waiting for a workspace" />
      <CardBody>
        <p className="mb-3 text-sm text-fg-2">The Granola poller could not tell which workspace these belong to, so they were not saved anywhere yet.</p>
        {err && <Alert tone="alarm" className="mb-3">{err}</Alert>}
        <ul className="divide-y divide-line-soft" aria-label="Unsorted calls">
          {rows.map(r => (
            <li key={r.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate text-fg-1">{r.title}</span>
              <span className="text-xs text-fg-3">{SOURCE_LABEL[r.source] ?? r.source} · {fmtDate(r.started_at)}</span>
              <Select aria-label={`Workspace for ${r.title}`} value={target[r.id] ?? ''} placeholder="Workspace" onChange={v => setTarget(t => ({ ...t, [r.id]: v }))} options={slugs.map(s => ({ value: s, label: labelOf(s) }))} />
              <Button size="xs" disabled={!target[r.id]} onClick={() => { void act(r.id, 'assign') }}>Save there</Button>
              <Button size="xs" variant="ghost" onClick={() => { void act(r.id, 'dismiss') }}>Dismiss</Button>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  )
}
