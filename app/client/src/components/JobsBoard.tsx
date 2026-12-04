import { useState, useCallback, useMemo, useEffect } from 'react'
import { ExternalLink, AlertCircle, Clock, Play, Pause, Inbox, CheckCircle2, Loader2, Target, Plus, Workflow, History, ChevronDown } from 'lucide-react'
import type { Objective, ObjectiveStatus, Workspace } from '@operationkit/shared'
import { useObjectives } from '../hooks/useObjectives'
import { useRoutines, isAutoPaused, type RoutineSummary, type StrategyOption, type StrategyJobInput } from '../hooks/useRoutines'
import { RoutineAutoPauseBanner } from './RoutineAutoPauseBanner'
import { HostCronJobs } from './jobs/HostCronJobs'
import { QueueAutostartPanel } from './settings/QueueAutostartPanel'
import { DeployWaitingPanel } from './settings/DeployWaitingPanel'
import { KnowledgeIndexPanel } from './jobs/KnowledgeIndexPanel'
import { MemoryHealthPanel } from './jobs/MemoryHealthPanel'
import { useAuth } from '../context/AuthContext'
import { ExecutionsPanel, type ExecutionsTarget } from './jobs/ExecutionsPanel'
import { WorkflowsPanel, RunStatusBadge } from './jobs/WorkflowsPanel'
import { countForWorkspace } from './jobs/workspaceTabCounts'
import { useFlows } from '../hooks/useFlows'
import { flowRunLane } from '../../../shared/flow/run-status'
import type { FlowRunSummary } from '../../../shared/flow/api'
import { HOST_CRON_ANCHOR, QUEUE_AUTOSTART_ANCHOR } from '../lib/routes'
import { useWorkspaces } from '../hooks/useWorkspaces'
import { SessionViewer } from './SessionViewer'
import { describeCron, formatCost, formatDateTime, formatRelativeTime, friendlyError, humanize } from '../lib/format'
import {
  PageContainer,
  PageHeader,
  Toolbar,
  Tabs,
  SegmentedControl,
  Badge,
  Button,
  StatusPill,
  DataTable,
  Alert,
  Modal,
  Menu,
  MenuTrigger,
  MenuContent,
  MenuItem,
  cn,
  type Column,
  type TabItem,
  type PipelineStatus,
} from './ui'
import { Select } from './ui/Select'
import { toast } from './ui/Toaster'

// Form field tokens (mirrors ConfigPage's input/select styling).
const fieldCls =
  'w-full min-w-0 rounded-md border border-line bg-surface-1 px-3 py-2 text-sm text-fg-0 ' +
  'placeholder-fg-3 transition-colors focus:border-accent focus:outline-none'
const labelCls = 'block text-xs font-medium uppercase tracking-eyebrow text-fg-3 mb-1'

interface JobsBoardProps {
  workspace: Workspace
}

// Jobs lanes are derived from objective status + the orthogonal job_disposition.
// A "job" is a routine-spawned objective (routine_id != null).
type JobLane = 'running' | 'needs_review' | 'complete'

const LANE_META: Record<JobLane, { label: string; hint: string; icon: typeof Loader2 }> = {
  running:      { label: 'Running',      hint: 'Automated runs in flight',                                  icon: Loader2 },
  needs_review: { label: 'Needs review', hint: 'Has a question or a system-improvement opportunity',        icon: AlertCircle },
  complete:     { label: 'Complete',     hint: 'Clean runs, nothing for you to do',                         icon: CheckCircle2 },
}
const LANE_ORDER: JobLane[] = ['running', 'needs_review', 'complete']

const ALL = 'all'

// obj 900640 (B4) — Jobs = agent jobs ∪ workflow runs (docs/design/WORKFLOWS.md §7.1).
// `view` switches the page between the Workflows tab (flow charts) and the Runs lanes;
// `kind` filters routines and lanes. Both live in the query string (?view=runs,
// ?view=workflows&flow=12, ?kind=flow) so a workflow's home card can deep-link
// straight to its diagram.
// obj 900675: the page is "Workflows" in the main nav and opens on the flow-chart
// view. The lanes moved to the "Runs" tab (?view=runs; the old ?view=jobs still
// works). A lane-only deep link (?kind=…, #host-cron) still lands on the lanes.
type JobsView = 'runs' | 'workflows'
type KindFilter = 'all' | 'agent' | 'flow'
const VIEW_TABS: TabItem[] = [
  { key: 'workflows', label: 'Workflows' },
  { key: 'runs', label: 'Runs' },
]

export function readQuery(): { view: JobsView; kind: KindFilter; flow: number | null } {
  const q = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search)
  const hash = typeof window === 'undefined' ? '' : window.location.hash
  const flow = Number(q.get('flow'))
  const kind: KindFilter = q.get('kind') === 'flow' ? 'flow' : q.get('kind') === 'agent' ? 'agent' : 'all'
  const v = q.get('view')
  const view: JobsView =
    v === 'workflows' ? 'workflows'
    : v === 'runs' || v === 'jobs' ? 'runs'
    : q.has('kind') || hash === '#' + HOST_CRON_ANCHOR || hash === '#' + QUEUE_AUTOSTART_ANCHOR ? 'runs'
    : 'workflows'
  return { view, kind, flow: Number.isInteger(flow) && flow > 0 ? flow : null }
}

function writeQuery(next: { view: JobsView; kind: KindFilter; flow: number | null }): void {
  if (typeof window === 'undefined') return
  const q = new URLSearchParams(window.location.search)
  const set = (k: string, v: string | null) => (v ? q.set(k, v) : q.delete(k))
  set('view', next.view === 'runs' ? 'runs' : null)
  set('kind', next.kind === 'all' ? null : next.kind)
  set('flow', next.view === 'workflows' && next.flow != null ? String(next.flow) : null)
  const qs = q.toString()
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`)
}

/** Relative time with the absolute local time in the tooltip. */
function TimeAgo({ at }: { at: string | null | undefined }) {
  const t = formatDateTime(at)
  return <span title={t.title}>{t.label}</span>
}

/** Map an ObjectiveStatus onto the canonical pipeline StatusPill status. */
function pipelineStatus(s: ObjectiveStatus): PipelineStatus {
  return s === 'ai_review' ? 'ai' : (s as PipelineStatus)
}

export function laneOf(o: Pick<Objective, 'status' | 'job_disposition'>): JobLane {
  if (o.status !== 'done') return 'running'
  return o.job_disposition === 'needs_review' ? 'needs_review' : 'complete'
}

export function JobsBoard(_props: JobsBoardProps) {
  // Jobs are workspace-agnostic automated runs; show them all regardless of the
  // board's workspace selector (admin-only surface). useObjectives('all') still
  // wires the same WebSocket live-update path the main board uses.
  // NOTE (obj 700082): the `scopeObjectives` render gate is INTENTIONALLY omitted
  // here — this surface is cross-workspace by design and filters via its own
  // `wsFilter` dropdown below. Do NOT add the gate; it would hide valid jobs.
  const { objectives, loading, error, changeStatus, connectionState } = useObjectives('all')
  const { routines, routinesEnabled, strategies, runNow, createStrategyJob, resume } = useRoutines()
  const { labelOf, workspaces } = useWorkspaces()
  const { flows, runs: flowRuns, flowsEnabled, loading: flowsLoading, runNow: runFlowNow, refresh: refreshFlows } = useFlows()
  const initialQuery = useMemo(readQuery, [])
  const [view, setView] = useState<JobsView>(initialQuery.view)
  const [kindFilter, setKindFilter] = useState<KindFilter>(initialQuery.kind)
  const [selectedFlow, setSelectedFlow] = useState<number | null>(initialQuery.flow)
  useEffect(() => { writeQuery({ view, kind: kindFilter, flow: selectedFlow }) }, [view, kindFilter, selectedFlow])

  const [sessionObjective, setSessionObjective] = useState<Objective | null>(null)
  const [wsFilter, setWsFilter] = useState<string>(ALL)
  const [authoring, setAuthoring] = useState(false)
  // "New workflow" is the page's one filled primary (obj 900807), so its
  // dialog is opened from the header; WorkflowsPanel renders it.
  const [newWorkflowOpen, setNewWorkflowOpen] = useState(false)
  const isAdmin = useAuth().user?.role === 'admin'
  // obj 900676 — the n8n-style Executions view (run list + the selected run's log).
  const [executions, setExecutions] = useState<ExecutionsTarget | null>(null)

  // /settings/platform redirects to /jobs#host-cron (obj 900495): land on that section.
  // /jobs#queue-auto-start (obj 901490) lands on the Queue auto-start card the same way;
  // that card renders after an admin fetch, so retry briefly until it is in the page.
  useEffect(() => {
    const anchor = window.location.hash.slice(1)
    if (anchor !== HOST_CRON_ANCHOR && anchor !== QUEUE_AUTOSTART_ANCHOR) return
    let tries = 0
    let t: ReturnType<typeof setTimeout>
    const go = () => {
      const el = document.getElementById(anchor)
      if (el) { el.scrollIntoView({ block: 'start' }); return }
      if (++tries < 20) t = setTimeout(go, 100)
    }
    t = setTimeout(go, 50)
    return () => clearTimeout(t)
  }, [])

  // jobs = routine-spawned objectives. Newest run first within each lane.
  const allJobs = useMemo(
    () => objectives.filter(o => o.routine_id != null).sort((a, b) => b.id - a.id),
    [objectives]
  )

  // Workspace filter options: the union of workspaces present across scheduled
  // routines AND past job runs — so e.g. a example3 job/routine shows up
  // without any hardcoded list (workspaces are created dynamically).
  const wsOptions = useMemo(() => {
    const set = new Set<string>()
    for (const r of routines) set.add(r.workspace)
    for (const j of allJobs) if (j.workspace) set.add(j.workspace)
    for (const f of flows) set.add(f.workspace)
    return Array.from(set).sort()
  }, [routines, allJobs, flows])

  const jobs = useMemo(
    () => (kindFilter === 'flow' ? [] : wsFilter === ALL ? allJobs : allJobs.filter(j => j.workspace === wsFilter)),
    [allJobs, wsFilter, kindFilter]
  )
  const visibleRoutines = useMemo(
    () => routines
      .filter(r => wsFilter === ALL || r.workspace === wsFilter)
      .filter(r => kindFilter === 'all' || (kindFilter === 'flow') === (r.kind === 'flow')),
    [routines, wsFilter, kindFilter]
  )
  // Auto-pause banner: every auto-paused routine of the workspace, whatever the kind filter.
  const bannerRoutines = useMemo(
    () => (wsFilter === ALL ? routines : routines.filter(r => r.workspace === wsFilter)),
    [routines, wsFilter]
  )
  const visibleFlows = useMemo(
    () => (wsFilter === ALL ? flows : flows.filter(f => f.workspace === wsFilter)),
    [flows, wsFilter]
  )
  const visibleFlowRuns = useMemo(
    () => (kindFilter === 'agent' ? [] : wsFilter === ALL ? flowRuns : flowRuns.filter(r => r.workspace === wsFilter)),
    [flowRuns, wsFilter, kindFilter]
  )
  const flowLanes = useMemo(() => {
    const map: Record<JobLane, FlowRunSummary[]> = { running: [], needs_review: [], complete: [] }
    for (const r of visibleFlowRuns) map[flowRunLane(r)].push(r)
    return map
  }, [visibleFlowRuns])
  const openFlow = useCallback((flowId: number) => {
    setSelectedFlow(flowId)
    setView('workflows')
  }, [])

  // obj 900676 — clicking a routine, a job run or a workflow run opens its executions.
  const openRoutineRuns = useCallback((r: RoutineSummary) => {
    setExecutions({ type: 'routine', routineId: r.id, title: r.title })
  }, [])
  const openJobRun = useCallback((job: Objective) => {
    if (job.routine_id == null) { setSessionObjective(job); return }
    const routine = routines.find(r => r.id === job.routine_id)
    setExecutions({ type: 'routine', routineId: job.routine_id, title: routine?.title ?? job.title, focus: { objectiveId: job.id } })
  }, [routines])
  const openFlowRun = useCallback((run: FlowRunSummary) => {
    setExecutions({ type: 'flow', flowId: run.flow_id, title: run.flow_name, focus: { flowRunId: run.id } })
  }, [])
  const openSessionById = useCallback(async (id: number) => {
    const known = objectives.find(o => o.id === id)
    if (known) { setSessionObjective(known); return }
    try {
      const r = await fetch(`/api/objectives/${id}`, { credentials: 'include' })
      if (r.ok) setSessionObjective((await r.json()) as Objective)
    } catch { /* the executions view stays open */ }
  }, [objectives])

  // Backlinks: objectives any job spawned via an in-thread handoff.
  const spawnedByJob = useMemo(() => {
    const map = new Map<number, Objective[]>()
    for (const o of objectives) {
      if (o.source_job_id == null) continue
      const arr = map.get(o.source_job_id) || []
      arr.push(o)
      map.set(o.source_job_id, arr)
    }
    return map
  }, [objectives])

  const lanes = useMemo(() => {
    const map: Record<JobLane, Objective[]> = { running: [], needs_review: [], complete: [] }
    for (const j of jobs) map[laneOf(j)].push(j)
    return map
  }, [jobs])

  const handleChangeStatus = useCallback(
    async (id: number, status: ObjectiveStatus) => {
      try {
        await changeStatus(id, status)
      } catch {
        /* surfaced via the hook's error state */
      }
    },
    [changeStatus]
  )

  // Workspace filter as Tabs (chips collapsed onto the accent token system —
  // no per-workspace color sprawl).
  // obj 900868: each count is the number of rows THIS view shows for that
  // workspace (workflows on Workflows; runs of the picked kind on Runs), never a
  // fixed jobs + runs total that the list below may not contain.
  const wsTabs: TabItem[] = useMemo(() => {
    const input = { view, kind: kindFilter, jobs: allJobs, flowRuns, flows }
    return [
      { key: ALL, label: 'All', count: countForWorkspace(input, null) },
      ...wsOptions.map(ws => ({ key: ws, label: labelOf(ws), count: countForWorkspace(input, ws) })),
    ]
  }, [view, kindFilter, wsOptions, allJobs, flowRuns, flows, labelOf])
  const kindTabs: TabItem[] = useMemo(
    () => [
      { key: 'all', label: 'All' },
      { key: 'agent', label: 'Bot runs' },
      { key: 'flow', label: 'Workflows' },
    ],
    []
  )

  const enabledCount = visibleRoutines.filter(r => r.enabled).length

  // ── Routines table — routines are the global DataTable. ──
  const routineColumns: Column<RoutineSummary>[] = [
    {
      key: 'title',
      header: 'Scheduled task',
      cell: r => (
        <div className="flex items-center gap-2">
          <span
            className={cn(
              'inline-flex h-1.5 w-1.5 shrink-0 rounded-full',
              r.enabled ? 'bg-status-working' : 'bg-fg-3',
            )}
            aria-label={r.enabled ? 'enabled' : 'disabled'}
          />
          <span className="truncate font-medium text-fg-0" title={r.title}>{r.title}</span>
          {r.kind === 'flow' && r.flow_id != null && (
            <button
              type="button"
              className="shrink-0 text-xs text-accent-hover hover:underline"
              onClick={e => { e.stopPropagation(); openFlow(r.flow_id as number) }}
            >
              Diagram
            </button>
          )}
        </div>
      ),
    },
    {
      key: 'workspace',
      header: 'Workspace',
      cell: r => <Badge tone="neutral">{labelOf(r.workspace)}</Badge>,
    },
    {
      key: 'strategy',
      header: 'Owner',
      cell: r =>
        r.strategy_title ? (
          <span className="inline-flex items-center gap-1 text-xs text-accent-hover" title={`Owned by strategy card #${r.strategy_objective_id}`}>
            <Target className="h-3 w-3 shrink-0" />
            <span className="truncate max-w-[160px]">{r.strategy_title}</span>
          </span>
        ) : (
          <span className="text-fg-3">Standalone</span>
        ),
    },
    {
      // obj 64 Part B — script kind, last script result, failure streak, auto-pause.
      key: 'health',
      header: 'Health',
      cell: r => <RoutineHealthBadges routine={r} />,
    },
    {
      key: 'cadence',
      header: 'Schedule',
      // Routine crons match on the server clock (UTC).
      cell: r => describeCron(r.cron_expr, { utc: true }),
    },
    {
      key: 'next',
      header: 'Next run',
      sortable: true,
      sortValue: r => r.next_run_at ?? '',
      cell: r =>
        r.enabled && r.next_run_at
          ? <span title={formatDateTime(r.next_run_at).title}>{formatRelativeTime(r.next_run_at)}</span>
          : <span className="text-fg-3">Paused</span>,
    },
    {
      key: 'last',
      header: 'Last run',
      align: 'right',
      sortable: true,
      sortValue: r => r.last_run_at ?? '',
      cell: r => (r.last_run_at ? <TimeAgo at={r.last_run_at} /> : '—'),
    },
    {
      key: 'inflight',
      header: 'In flight',
      align: 'right',
      sortable: true,
      sortValue: r => r.pending,
      cell: r =>
        r.pending > 0 ? <Badge tone="info">{r.pending} in flight</Badge> : <span className="text-fg-3">—</span>,
    },
  ]

  // ── Lane table columns — shared across the three outcome lanes. ──
  const laneColumns: Column<Objective>[] = [
    {
      key: 'title',
      header: 'Run',
      cell: job => {
        const summary = job.last_session_summary?.trim()
        const spawned = spawnedByJob.get(job.id) ?? []
        return (
          <div className="min-w-0">
            <div className="truncate font-medium text-fg-0" title={job.title}>{job.title}</div>
            {job.job_disposition === 'needs_review' && job.job_review_note && (
              <div className="mt-1 rounded-md bg-warning/10 px-2 py-1 text-xs leading-snug text-warning">
                {job.job_review_note}
              </div>
            )}
            {summary && (
              <p className="mt-1 line-clamp-2 text-xs leading-snug text-fg-2">{summary}</p>
            )}
            {spawned.length > 0 && (
              <div className="mt-1 flex flex-col gap-0.5">
                {spawned.map(s => (
                  <span key={s.id} className="inline-flex items-center gap-1 text-xs text-accent-hover">
                    <ExternalLink className="h-3 w-3" />
                    Started card #{s.id}: {s.title}
                  </span>
                ))}
              </div>
            )}
          </div>
        )
      },
    },
    {
      key: 'workspace',
      header: 'Workspace',
      hideOnMobile: true,
      cell: job => <Badge tone="neutral">{labelOf(job.workspace)}</Badge>,
    },
    {
      key: 'status',
      header: 'Status',
      cell: job =>
        job.job_disposition === 'needs_review'
          ? <StatusPill status="human" />
          : <StatusPill status={pipelineStatus(job.status)} />,
    },
    {
      key: 'id',
      header: 'Run',
      mono: true,
      hideOnMobile: true,
      cell: job => <Badge tone="neutral" mono>#{job.id}</Badge>,
    },
    {
      key: 'created',
      header: 'Started',
      align: 'right',
      sortable: true,
      sortValue: job => job.created_at,
      cell: job => <TimeAgo at={job.created_at} />,
    },
    {
      key: 'cost',
      header: 'Cost',
      align: 'right',
      hideOnMobile: true,
      sortable: true,
      sortValue: job => Number(job.total_cost_usd) || 0,
      cell: job => {
        const c = Number(job.total_cost_usd) || 0
        return c > 0 ? formatCost(c) : <span className="text-fg-3">—</span>
      },
    },
  ]

  // ── Workflow-run lane columns (obj 900640) — the same lanes, one row per flow run. ──
  const flowRunColumns: Column<FlowRunSummary>[] = [
    {
      key: 'title',
      header: 'Workflow run',
      cell: r => (
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Workflow className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-label="workflow" />
            <span className="truncate font-medium text-fg-0" title={r.flow_name}>{r.flow_name}</span>
          </div>
          {r.error && (
            <p className="mt-1 line-clamp-2 text-xs leading-snug text-danger" title={humanize(r.error.type)}>
              {r.error.title}
            </p>
          )}
        </div>
      ),
    },
    { key: 'workspace', header: 'Workspace', hideOnMobile: true, cell: r => <Badge tone="neutral">{labelOf(r.workspace)}</Badge> },
    { key: 'status', header: 'Status', cell: r => <RunStatusBadge run={r} /> },
    { key: 'id', header: 'Run', mono: true, hideOnMobile: true, cell: r => <Badge tone="neutral" mono>run #{r.id}</Badge> },
    { key: 'created', header: 'Started', align: 'right', sortable: true, sortValue: r => r.created_at, cell: r => <TimeAgo at={r.created_at} /> },
    {
      key: 'cost',
      header: 'Cost',
      align: 'right',
      hideOnMobile: true,
      cell: r => (r.spent_usd > 0 ? formatCost(r.spent_usd) : <span className="text-fg-3">—</span>),
    },
  ]

  const workflowRunCount = visibleFlowRuns.length
  const needsReviewCount = lanes.needs_review.length + flowLanes.needs_review.length

  return (
    <PageContainer width="wide">
      <PageHeader
        title="Workflows"
        description={
          `${jobs.length + workflowRunCount} automated ${jobs.length + workflowRunCount === 1 ? 'run' : 'runs'}` +
          ` · ${visibleRoutines.length} scheduled · ${enabledCount} active` +
          ` · ${visibleFlows.length} ${visibleFlows.length === 1 ? 'workflow' : 'workflows'}`
        }
        actions={
          <div className="flex items-center gap-2">
            {needsReviewCount > 0 && (
              <Badge tone="amber">{needsReviewCount} {needsReviewCount === 1 ? 'needs' : 'need'} review</Badge>
            )}
            {!routinesEnabled && (
              <Badge tone="alarm">
                <Pause className="h-3 w-3" /> Scheduler paused
              </Badge>
            )}
            {/* One filled primary, and it matches the title (obj 900807):
                New workflow. A scheduled task is the rarer create, so it sits
                in the menu beside it. */}
            {workspaces.length > 0 ? (
              <div className="flex items-center gap-1">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => { setView('workflows'); setNewWorkflowOpen(true) }}
                  leftIcon={<Plus className="h-3.5 w-3.5" />}
                  data-testid="new-workflow-button"
                >
                  New workflow
                </Button>
                <Menu>
                  <MenuTrigger
                    aria-label="More ways to create"
                    data-testid="workflows-create-menu"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-line bg-surface-2 text-fg-1 outline-none transition-colors duration-fast hover:border-line-strong hover:bg-surface-3 focus-visible:ring-2 focus-visible:ring-accent/60"
                  >
                    <ChevronDown className="h-4 w-4" aria-hidden="true" />
                  </MenuTrigger>
                  <MenuContent aria-label="Create" side="bottom" align="end">
                    <MenuItem value="scheduled-task" label="New scheduled task" icon={<Target className="h-4 w-4" />} onSelect={() => setAuthoring(true)}>
                      New scheduled task
                    </MenuItem>
                  </MenuContent>
                </Menu>
              </div>
            ) : (
              <Button variant="primary" size="sm" onClick={() => setAuthoring(true)} leftIcon={<Plus className="h-3.5 w-3.5" />}>
                New scheduled task
              </Button>
            )}
          </div>
        }
      />

      {error && (
        <Alert tone="alarm" title="Some runs could not be loaded" className="mb-4">
          {friendlyError(error).message}
          <details className="mt-1 text-xs text-fg-3"><summary>Details</summary>{error}</details>
        </Alert>
      )}

      {/* Workflows | Runs (obj 900640; Workflows first since obj 900675) — the
          page's ONE tab level. The filters ride on the same row (obj 900807):
          they used to stack as a second segmented row under the tabs. */}
      <Toolbar
        left={<Tabs items={VIEW_TABS} value={view} onChange={k => setView(k === 'runs' ? 'runs' : 'workflows')} label="Workflows views" />}
        right={
          <>
            {view === 'runs' && <SegmentedControl items={kindTabs} value={kindFilter} onChange={k => setKindFilter(k as KindFilter)} label="Run kind" />}
            {wsOptions.length > 0 && (
              <Select aria-label="Workspace" value={wsFilter} onChange={v => setWsFilter(v)}>
                {wsTabs.map(t => (
                  <option key={t.key} value={t.key}>
                    {t.key === ALL ? 'All workspaces' : t.label}{t.count != null ? ` (${t.count})` : ''}
                  </option>
                ))}
              </Select>
            )}
          </>
        }
      />

      {/* Auto-paused routines (K consecutive failures) with one-click Resume —
          agent, script and workflow routines alike. */}
      <RoutineAutoPauseBanner routines={bannerRoutines} onResume={resume} />

      {view === 'workflows' ? (
        <WorkflowsPanel
          flows={visibleFlows}
          flowsEnabled={flowsEnabled}
          loading={flowsLoading}
          labelOf={labelOf}
          selectedId={selectedFlow}
          onSelect={setSelectedFlow}
          onRunNow={runFlowNow}
          onRunLifecycle={refreshFlows}
          workspaces={workspaces.map(w => w.slug)}
          defaultWorkspace={wsFilter !== ALL ? wsFilter : null}
          onCreated={r => { void refreshFlows(); setSelectedFlow(r.flow_id) }}
          onDetailsSaved={() => { void refreshFlows() }}
          newOpen={newWorkflowOpen}
          onNewOpenChange={setNewWorkflowOpen}
          onOpenRunLog={(f, runId) => setExecutions({ type: 'flow', flowId: f.id, title: f.name, ...(runId != null ? { focus: { flowRunId: runId } } : {}) })}
        />
      ) : (<>

      {/* ── Scheduled routines — the global DataTable. ── */}
      <section className="mb-6 space-y-2">
        <h3 className="flex items-center gap-2 text-xs uppercase tracking-eyebrow text-fg-3 font-semibold">
          <Clock className="h-3.5 w-3.5" /> Scheduled tasks
        </h3>
        <p className="max-w-3xl text-sm leading-snug text-fg-2">
          A scheduled task is one instruction that runs by itself on a schedule. A bot task opens a card for each run; a script task runs a command; a task marked Workflow starts a step-by-step workflow. A task can belong to a strategy, the goal card it reports to. Click a task or a run to see every recorded run and what happened in it.
        </p>
        <DataTable
          columns={routineColumns}
          rows={visibleRoutines}
          rowKey={r => r.id}
          loading={loading}
          initialSort={{ key: 'next', dir: 'asc' }}
          mobileTitle={r => (
            <span className="font-medium text-fg-0" title={r.title}>{r.title}</span>
          )}
          onRowClick={openRoutineRuns}
          rowActions={r => (
            <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => openRoutineRuns(r)}
                leftIcon={<History className="h-3.5 w-3.5" />}
              >
                Runs
              </Button>
              <RunNowButton routine={r} onRunNow={runNow} />
            </div>
          )}
          empty={{
            icon: <Clock className="h-5 w-5" />,
            title: 'No scheduled tasks',
            description: wsFilter !== ALL ? `Nothing scheduled for ${labelOf(wsFilter)}.` : 'Scheduled tasks you create will appear here.',
          }}
        />
      </section>

      {/* ── Host cron (obj 900495; was Settings → Platform). ── */}
      {kindFilter !== 'flow' && <HostCronJobs />}

      {/* ── Queue auto-start (obj 900686; the last thing that was on Settings → Platform). Admin API. ── */}
      {kindFilter !== 'flow' && isAdmin && <QueueAutostartPanel />}

      {/* ── Merged, waiting for deploy (obj 901389). Read-only, admin API. ── */}
      {kindFilter !== 'flow' && isAdmin && <DeployWaitingPanel />}

      {/* ── Knowledge index for hybrid search (embedding backfill / re-embed jobs). Admin API. ── */}
      {kindFilter !== 'flow' && isAdmin && <KnowledgeIndexPanel />}

      {/* ── Memory log health (obj 902191): event-log counts and freshness. Counts only, read-only. ── */}
      {kindFilter !== 'flow' && isAdmin && <MemoryHealthPanel />}

      {/* ── Outcome lanes — Running / Needs Review / Complete. ── */}
      {LANE_ORDER.map(lane => {
        const meta = LANE_META[lane]
        const Icon = meta.icon
        const rows = lanes[lane]
        const runRows = flowLanes[lane]
        return (
          <section key={lane} className="mb-6 space-y-2">
            <h3
              className={cn(
                'flex items-center gap-2 text-xs uppercase tracking-eyebrow font-semibold',
                lane === 'needs_review' ? 'text-warning' : 'text-fg-3',
              )}
            >
              <Icon className={cn('h-3.5 w-3.5', lane === 'running' && 'animate-spin')} strokeWidth={1.75} />
              {meta.label}
              <span className="text-fg-3">{rows.length + runRows.length}</span>
            </h3>
            {kindFilter !== 'flow' && (rows.length > 0 || runRows.length === 0 || loading) && (
            <DataTable
              columns={laneColumns}
              rows={rows}
              rowKey={job => job.id}
              loading={loading}
              onRowClick={openJobRun}
              mobileTitle={job => (
                <span className="font-medium text-fg-0" title={job.title}>{job.title}</span>
              )}
              rowActions={job => (
                <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
                  <Button variant="ghost" size="sm" onClick={() => openJobRun(job)}>
                    Log
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setSessionObjective(job)}>
                    Open
                  </Button>
                </div>
              )}
              empty={{
                icon: <Inbox className="h-5 w-5" />,
                title: meta.label === 'Running' ? 'Nothing running' : `Nothing in ${meta.label}`,
                description: meta.hint,
              }}
            />
            )}
            {(kindFilter === 'flow' || runRows.length > 0) && (
              <DataTable
                columns={flowRunColumns}
                rows={runRows}
                rowKey={r => `flow-run-${r.id}`}
                loading={flowsLoading}
                onRowClick={openFlowRun}
                mobileTitle={r => <span className="font-medium text-fg-0">{r.flow_name}</span>}
                rowActions={r => (
                  <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
                    <Button variant="ghost" size="sm" onClick={() => openFlowRun(r)}>
                      Log
                    </Button>
                    <Button variant="secondary" size="sm" onClick={() => openFlow(r.flow_id)}>
                      Diagram
                    </Button>
                  </div>
                )}
                empty={{
                  icon: <Workflow className="h-5 w-5" />,
                  title: `No workflow runs in ${meta.label}`,
                  description: meta.hint,
                }}
              />
            )}
          </section>
        )
      })}
      </>)}

      {executions && (
        <ExecutionsPanel
          target={executions}
          onClose={() => setExecutions(null)}
          onOpenSession={id => { void openSessionById(id) }}
          onOpenDiagram={flowId => { setExecutions(null); openFlow(flowId) }}
        />
      )}

      {sessionObjective && (() => {
        const live = objectives.find(o => o.id === sessionObjective.id) ?? sessionObjective
        return (
          <SessionViewer
            objective={live}
            onClose={() => setSessionObjective(null)}
            onChangeStatus={handleChangeStatus}
          />
        )
      })()}

      {authoring && (
        <NewStrategyJobModal
          strategies={strategies}
          workspaces={workspaces.map(w => ({ slug: w.slug, name: w.name }))}
          defaultWorkspace={wsFilter !== ALL ? wsFilter : (workspaces[0]?.slug ?? '')}
          onClose={() => setAuthoring(false)}
          onCreate={createStrategyJob}
        />
      )}
    </PageContainer>
  )
}

const CADENCES: { value: StrategyJobInput['cadence']; label: string }[] = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'weekdays', label: 'Every weekday' },
  { value: 'daily', label: 'Daily' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'hourly', label: 'Hourly' },
]
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/**
 * Author a Strategy-owned recurring Job (obj 2384). A strategy is created (or an
 * existing one chosen) and a recurring research routine is linked to it — the
 * cadence picker + prompt translate to cron + objective_template server-side, so
 * nobody hand-writes a cron or a JSON template.
 */
function NewStrategyJobModal({
  strategies,
  workspaces,
  defaultWorkspace,
  onClose,
  onCreate,
}: {
  strategies: StrategyOption[]
  workspaces: { slug: string; name: string }[]
  defaultWorkspace: string
  onClose: () => void
  onCreate: (input: StrategyJobInput) => Promise<{ ok: boolean; error?: string }>
}) {
  const NEW = '__new__'
  const [strategyChoice, setStrategyChoice] = useState<string>(strategies.length ? String(strategies[0].id) : NEW)
  const [strategyTitle, setStrategyTitle] = useState('')
  const [workspace, setWorkspace] = useState(defaultWorkspace)
  const [jobTitle, setJobTitle] = useState('')
  const [jobPrompt, setJobPrompt] = useState('')
  const [cadence, setCadence] = useState<StrategyJobInput['cadence']>('weekly')
  const [dow, setDow] = useState(1)
  const [dom, setDom] = useState(1)
  const [hour, setHour] = useState(9)
  const [enabled, setEnabled] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const creatingNew = strategyChoice === NEW
  const valid =
    jobTitle.trim() && jobPrompt.trim() && workspace.trim() &&
    (!creatingNew || strategyTitle.trim())

  const submit = useCallback(async () => {
    setBusy(true)
    setErr(null)
    const input: StrategyJobInput = {
      workspace,
      job_title: jobTitle.trim(),
      job_prompt: jobPrompt.trim(),
      cadence,
      hour,
      minute: 7,
      day_of_week: dow,
      day_of_month: dom,
      enabled,
      ...(creatingNew
        ? { strategy_title: strategyTitle.trim() }
        : { strategy_objective_id: Number(strategyChoice) }),
    }
    const res = await onCreate(input)
    setBusy(false)
    if (res.ok) onClose()
    else setErr(res.error || 'Failed to create')
  }, [workspace, jobTitle, jobPrompt, cadence, hour, dow, dom, enabled, creatingNew, strategyTitle, strategyChoice, onCreate, onClose])

  return (
    <Modal open onClose={onClose} labelledBy="new-strategy-job-title" panelClassName="w-full max-w-lg">
      <div className="p-5">
        <h2 id="new-strategy-job-title" className="flex items-center gap-2 text-lg font-semibold text-fg-0">
          <Target className="h-4 w-4 text-accent" /> New scheduled task
        </h2>
        <p className="mt-1 text-xs text-fg-2">
          A strategy is a goal card: it does not run by itself. A scheduled task does the recurring work for it (for example weekly research); each run becomes a sub-card of the strategy and its summary feeds back into the strategy&apos;s context.
        </p>

        <div className="mt-4 space-y-3">
          <div>
            <label className={labelCls}>Owning strategy</label>
            <Select className="w-full" aria-label="Owning strategy" value={strategyChoice} onChange={v => setStrategyChoice(v)}>
              {strategies.map(s => (
                <option key={s.id} value={String(s.id)}>{s.title}</option>
              ))}
              <option value={NEW}>New strategy…</option>
            </Select>
          </div>

          {creatingNew && (
            <div>
              <label className={labelCls}>New strategy name</label>
              <input
                className={fieldCls}
                placeholder="e.g. GEO/SEO competitive positioning"
                value={strategyTitle}
                onChange={e => setStrategyTitle(e.target.value)}
              />
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Workspace</label>
              <Select className="w-full" aria-label="Workspace" value={workspace} onChange={v => setWorkspace(v)}>
                {workspaces.map(w => <option key={w.slug} value={w.slug}>{w.name}</option>)}
              </Select>
            </div>
            <div>
              <label className={labelCls}>Schedule</label>
              <Select className="w-full" aria-label="Schedule" value={cadence} onChange={v => setCadence(v as StrategyJobInput['cadence'])}>
                {CADENCES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {cadence === 'weekly' && (
              <div>
                <label className={labelCls}>Day of week</label>
                <Select className="w-full" aria-label="Day of week" value={String(dow)} onChange={v => setDow(Number(v))}>
                  {DOW.map((d, i) => <option key={i} value={i}>{d}</option>)}
                </Select>
              </div>
            )}
            {cadence === 'monthly' && (
              <div>
                <label className={labelCls}>Day of month</label>
                <Select className="w-full" aria-label="Day of month" value={String(dom)} onChange={v => setDom(Number(v))}>
                  {Array.from({ length: 28 }, (_, i) => i + 1).map(d => <option key={d} value={d}>{d}</option>)}
                </Select>
              </div>
            )}
            {cadence !== 'hourly' && (
              <div>
                <label className={labelCls}>Hour (24h, UTC)</label>
                <Select className="w-full" aria-label="Hour" value={String(hour)} onChange={v => setHour(Number(v))}>
                  {Array.from({ length: 24 }, (_, i) => i).map(h => <option key={h} value={h}>{String(h).padStart(2, '0')}:07</option>)}
                </Select>
              </div>
            )}
          </div>

          <div>
            <label className={labelCls}>Task name</label>
            <input
              className={fieldCls}
              placeholder="e.g. Weekly competitor research"
              value={jobTitle}
              onChange={e => setJobTitle(e.target.value)}
            />
          </div>

          <div>
            <label className={labelCls}>What should each run do?</label>
            <textarea
              className={cn(fieldCls, 'min-h-[88px] resize-y')}
              placeholder="e.g. Research what our top 3 competitors shipped this week, summarize positioning shifts, and flag anything that affects our GEO/SEO strategy."
              value={jobPrompt}
              onChange={e => setJobPrompt(e.target.value)}
            />
          </div>

          <label className="flex items-center gap-2 text-sm text-fg-1">
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
            Enable on the schedule immediately
          </label>

          {err && (
            <Alert tone="alarm" title="Could not create">
              {friendlyError(err).message}
              <details className="mt-1 text-xs text-fg-3"><summary>Details</summary>{err}</details>
            </Alert>
          )}
        </div>

        <div className="mt-5 flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" size="sm" onClick={submit} disabled={!valid || busy}>
            {busy ? 'Creating…' : 'Create scheduled task'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

const SCRIPT_STATUS_TONE = { ok: 'verify', alert: 'amber', failed: 'alarm' } as const

/** Compact per-routine health: kind, last script result, failure streak, auto-pause. */
function RoutineHealthBadges({ routine: r }: { routine: RoutineSummary }) {
  const streak = r.consecutive_failures ?? 0
  const tip = [r.last_error, r.last_output_tail?.slice(-300)].filter(Boolean).join('\n')
  return (
    <div className="flex flex-wrap items-center gap-1" title={tip || undefined}>
      {r.kind === 'script' && <Badge tone="neutral">Script</Badge>}
      {r.kind === 'flow' && <Badge tone="accent">Workflow</Badge>}
      {r.kind === 'script' && r.last_run_status && (
        <Badge tone={SCRIPT_STATUS_TONE[r.last_run_status]}>
          {humanize(r.last_run_status, { ok: 'OK' })}
          {r.last_run_status === 'failed' && r.last_exit_code != null ? ` (${r.last_exit_code})` : ''}
        </Badge>
      )}
      {isAutoPaused(r) ? (
        <Badge tone="alarm">Auto-paused</Badge>
      ) : streak > 0 ? (
        <Badge tone="amber">
          {streak}/{r.auto_pause_threshold || '∞'} failed
        </Badge>
      ) : r.kind !== 'script' && r.kind !== 'flow' ? (
        <span className="text-fg-3">—</span>
      ) : null}
    </div>
  )
}

/** "Run now" affordance for a routine row — the runNow handler and busy
 *  state; started / blocked feedback is a ui/Toaster toast (UI SDK, announced
 *  in a live region; obj 900819) naming the routine, since it no longer sits
 *  beside the row. */
function RunNowButton({
  routine,
  onRunNow,
}: {
  routine: RoutineSummary
  onRunNow: (id: number) => Promise<{ ok: boolean; reason?: string }>
}) {
  const [busy, setBusy] = useState(false)

  const handleRun = useCallback(async () => {
    setBusy(true)
    const name = routine.title || routine.name
    try {
      const res = await onRunNow(routine.id)
      if (res.ok) toast.success(`Started: ${name}`)
      else toast.error(`Blocked: ${name}`, res.reason ? { description: /^[a-z0-9_]+$/.test(res.reason) ? humanize(res.reason) : res.reason } : undefined)
    } catch (e) {
      toast.error(`Run failed: ${name}`, { description: friendlyError(e).message })
    } finally {
      setBusy(false)
    }
  }, [routine.id, routine.title, routine.name, onRunNow])

  return (
    <div className="flex items-center gap-2">
      <Button
        variant="secondary"
        size="sm"
        onClick={handleRun}
        disabled={busy}
        leftIcon={<Play className={cn('h-3.5 w-3.5', busy && 'animate-pulse')} />}
      >
        {busy ? 'Running…' : 'Run now'}
      </Button>
    </div>
  )
}
