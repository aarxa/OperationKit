import { Router } from 'express'
import { requireAuth, requireAdmin, type AuthRequest } from '../middleware/auth.js'
import {
  listModels,
  listEnabledModels,
  getDefaultModelId,
  setModelEnabled,
  setDefaultModel,
  setPlannerModel,
  reviewerPreferDifferentModelEnabled,
  REVIEWER_PREFER_DIFFERENT_MODEL_SETTING,
} from '../services/model-registry.js'
import {
  refreshProviderModels,
  getLastRefreshReport,
  autoRefreshIntervalHours,
} from '../services/model-refresh.js'
import { getDb } from '../db/index.js'
import { readSettingValue, recordSettingChange } from '../lib/setting-changes.js'

const router = Router()

// Enabled models + the configured default — drives the objective create/edit
// dropdown. Any authenticated user can read it (members create objectives too).
router.get('/', requireAuth, (_req: AuthRequest, res) => {
  res.json({ models: listEnabledModels(), default: getDefaultModelId() })
})

// Full registry incl. disabled rows — backs the admin Models settings page.
router.get('/all', requireAuth, requireAdmin, (_req: AuthRequest, res) => {
  res.json({ models: listModels() })
})

// Provider refresh (obj 900679). GET = the last report (per-provider status,
// what was added, what failed and why) + the automatic-refresh interval. POST
// pulls every connected provider's live model list now and returns the new
// report with the updated registry. A provider that cannot be reached is an
// entry with status 'error' in the report, not an HTTP failure, so one dead
// provider never hides the others' results.
router.get('/refresh', requireAuth, requireAdmin, (_req: AuthRequest, res) => {
  res.json({ report: getLastRefreshReport(), auto_refresh_hours: autoRefreshIntervalHours() })
})

router.post('/refresh', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
  try {
    const report = await refreshProviderModels('manual')
    res.json({ report, models: listModels(), auto_refresh_hours: autoRefreshIntervalHours() })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Refresh failed' })
  }
})

// Toggle enabled / set default / set planner. Admin only. One field per call in
// practice; processed enabled → default → planner. Service throws (→ 400) on
// invalid transitions (e.g. disabling the active default, unknown id).
router.patch('/:id', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  const id = String(req.params.id)
  const body = req.body as { enabled?: boolean; is_default?: boolean; is_planner?: boolean }
  try {
    if (typeof body.enabled === 'boolean') setModelEnabled(id, body.enabled)
    if (body.is_default === true) setDefaultModel(id)
    if (body.is_planner === true) setPlannerModel(id)
    res.json({ models: listModels() })
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed' })
  }
})

// obj 901966 (public issue #163) — "prefer a different model than the worker"
// for the AI reviewer. Off by default (today's behaviour, unchanged review
// speed/cost); admin only.
router.get('/reviewer-settings', requireAuth, requireAdmin, (_req: AuthRequest, res) => {
  res.json({ prefer_different_model: reviewerPreferDifferentModelEnabled() })
})

router.put('/reviewer-settings', requireAuth, requireAdmin, (req: AuthRequest, res) => {
  const body = req.body as { prefer_different_model?: boolean }
  if (typeof body.prefer_different_model !== 'boolean') {
    res.status(400).json({ error: 'prefer_different_model must be a boolean' })
    return
  }
  const before = readSettingValue(getDb(), REVIEWER_PREFER_DIFFERENT_MODEL_SETTING)
  getDb()
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(REVIEWER_PREFER_DIFFERENT_MODEL_SETTING, body.prefer_different_model ? '1' : '0')
  // obj 902181: no audit table of its own, so the change goes to setting_changes (→ event log).
  recordSettingChange(getDb(), {
    key: REVIEWER_PREFER_DIFFERENT_MODEL_SETTING, oldValue: before, newValue: body.prefer_different_model ? '1' : '0',
    actor: `user:${req.user?.id ?? 'unknown'}`, actorUserId: req.user?.id ?? null, via: 'PUT /api/models/reviewer-settings',
  })
  res.json({ prefer_different_model: reviewerPreferDifferentModelEnabled() })
})

export default router
