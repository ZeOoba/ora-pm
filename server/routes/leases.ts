import { isOpenEnd } from '../lib/open-end'
import { Hono, type Context } from 'hono'
import { BAD_VERSION, saveRecord, takeVersion } from '../lib/record-save'
import { getDb } from '../db/client'
import {
  LeaseInsertSchema, LeaseUpdateSchema, LeaseAmendmentInsertSchema, LeaseChangeSchema, LeaseExtensionSchema, LeaseNoticeInsertSchema,
} from '../lib/schemas'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import { dbError } from '../lib/api-error'
import { scheduledLeaseEditProblem, type LeaseMoneyFields, type LeaseScheduleShape } from '../lib/lease-edit-guard'
import { planLeaseChange, type ChangeState } from '../lib/lease-change'
import { planLeaseExtension, type ExtensionInput, type ExtensionPlan, type ExtensionPreview, type ExtensionState } from '../lib/lease-extension'
import { parseListQuery, listErrorResponse } from '../lib/list-query'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }

export const leasesRouter = new Hono<{ Bindings: Env }>()

leasesRouter.get('/', async (c) => {
  const db = getDb(c.env)
  // Absent/empty `status` = all statuses; callers wanting only active leases
  // pass ?status=active (every current frontend caller already does).
  const status = c.req.query('status')
  const lq = parseListQuery(c, {
    sortable: ['start_date', 'end_date', 'base_rent_monthly', 'status'],
    defaultSort: 'end_date',
  })
  const base = db
    .from('leases')
    .select('*, tenants(name), units(suite, sf, properties(name))', { count: 'exact' })
  const { data, error, count, status: httpStatus } = await (status ? base.eq('status', status) : base)
    .order(lq.sort, { ascending: lq.ascending })
    .order('id')
    .range(...lq.range!)
  if (error) {
    return listErrorResponse(c, error, httpStatus, 'Failed to load leases', () => {
      const head = db.from('leases').select('id', { count: 'exact', head: true })
      return status ? head.eq('status', status) : head
    })
  }
  return c.json({ data, total: count ?? 0 })
})

leasesRouter.get('/:id', async (c) => {
  const db = getDb(c.env)
  const { data, error } = await db
    .from('leases')
    // 0020 abstract rows (provisions, rent schedule, concessions, critical dates) back the "Rights & Rules" tab.
    .select('*, tenants(*), units(*, properties(*)), lease_amendments(*), lease_documents(*), broker_commissions(*), tenant_notices(*), lease_provisions(*), lease_rent_schedule(*), lease_concessions(*), lease_critical_dates(*)')
    .eq('id', c.req.param('id'))
    .single()
  // Not-found is a 404, not a 500 — dbError always returns 500, so this
  // stays a plain generic response rather than routing through it.
  if (error) return c.json({ error: 'Lease not found' }, 404)
  return c.json({ data })
})

leasesRouter.post('/', async (c) => {
  const db = getDb(c.env)
  const raw = await c.req.json()
  const parsed = LeaseInsertSchema.safeParse(raw)
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { data, error } = await db.from('leases').insert(parsed.data).select().single()
  if (error) return dbError(c, error, 'Failed to create lease')
  // Auto-create renewal tracking record — swallow error if renewals table not ready
  if (data) {
    const lease = data as { id: string; end_date: string }
    await db.from('renewals').insert({
      lease_id: lease.id,
      expiration_date: lease.end_date,
      status: 'tracking',
    })
  }
  return c.json({ data }, 201)
})

leasesRouter.put('/:id', async (c) => {
  const db = getDb(c.env)
  const raw = await c.req.json()
  const { version, fields } = takeVersion(raw)
  if (version === null) return c.json(BAD_VERSION, 422)
  const parsed = LeaseUpdateSchema.safeParse(fields)
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const id = c.req.param('id')
  // Plan §5a item 2: a lease billed from its schedule ignores these fields; refuse edits that would look
  // like they change billing, or that move the term outside the schedule (billing would stop).
  const p = parsed.data as LeaseMoneyFields
  let wasOpenEnd = false
  if (['base_rent_monthly', 'cam_estimate_monthly', 'start_date', 'end_date'].some((k) => k in p)) {
    const [cur, rent, cam] = await Promise.all([
      db.from('leases').select('base_rent_monthly, cam_estimate_monthly, start_date, end_date').eq('id', id).maybeSingle(),
      db.from('lease_rent_schedule').select('effective_start, effective_end, superseded_at').eq('lease_id', id),
      db.from('lease_recurring_charges').select('id').eq('lease_id', id).eq('type', 'cam_estimate').is('superseded_at', null).limit(1),
    ])
    const readErr = cur.error ?? rent.error ?? cam.error
    if (readErr) return dbError(c, readErr, 'Failed to update lease')
    wasOpenEnd = isOpenEnd((cur.data as LeaseMoneyFields | null)?.end_date)
    if (cur.data) {
      const problem = scheduledLeaseEditProblem(cur.data as LeaseMoneyFields, p, {
        rent: (rent.data ?? []) as LeaseScheduleShape['rent'],
        hasActiveCam: (cam.data ?? []).length > 0,
      })
      if (problem) return c.json({ error: problem }, 409)
    }
  }
  const { data, error, conflict } = await saveRecord(c, db, 'leases', id, parsed.data, version)
  if (conflict !== null) return c.json({ error: conflict }, 409)
  if (error) return dbError(c, error, 'Failed to update lease')
  // A month-to-month lease given an end becomes an ordinary one, whose renewal is tracked (as POST does).
  if (wasOpenEnd && data.end_date && !isOpenEnd(data.end_date as string)) {
    const tracked = await db.from('renewals').upsert({ lease_id: id, expiration_date: data.end_date }, { onConflict: 'lease_id' })
    if (tracked.error) return dbError(c, tracked.error, 'The end date was saved, but its renewal could not be tracked')
  }
  return c.json({ data })
})

// POST /api/leases/:id/amendments
leasesRouter.post('/:id/amendments', async (c) => {
  const db = getDb(c.env)
  const raw = await c.req.json()
  const parsed = LeaseAmendmentInsertSchema.safeParse(raw)
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const { data, error } = await db
    .from('lease_amendments')
    .insert({ ...parsed.data, lease_id: c.req.param('id') })
    .select()
    .single()
  if (error) return dbError(c, error, 'Failed to create amendment')
  return c.json({ data }, 201)
})

// ── Lease extension (docs/plans/2026-12-22-lease-extension-plan.md) ───────────
// preview and save read the same rows and run the same planner, so what was reviewed is what is saved.
const easternDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d)

async function loadExtensionState(db: ReturnType<typeof getDb>, id: string, today: string): Promise<{ state: ExtensionState } | { error: { message: string; code?: string } } | { missing: true }> {
  const { data: lease, error } = await db.from('leases')
    .select('id, status, unit_id, start_date, end_date, base_rent_monthly, cam_estimate_monthly').eq('id', id).maybeSingle()
  if (error) return { error }
  if (!lease) return { missing: true }
  const [rent, recurring, concessions, others, notices, cpi] = await Promise.all([
    db.from('lease_rent_schedule').select('id, effective_start, effective_end, base_rent_monthly, superseded_at').eq('lease_id', id),
    db.from('lease_recurring_charges').select('id, type, charge_code, description, amount_monthly, effective_start, effective_end, superseded_at').eq('lease_id', id),
    db.from('lease_concessions').select('charge_type, period_start, period_end, kind, value, reason, clause_ref, superseded_at').eq('lease_id', id),
    db.from('leases').select('id, status, start_date, end_date, tenants(name)').eq('unit_id', lease.unit_id).neq('id', id).in('status', ['active', 'pending']),
    db.from('lease_critical_dates').select('critical_date').eq('lease_id', id).in('kind', ['option_notice', 'termination_notice']).gte('critical_date', today).order('critical_date'),
    db.from('lease_escalation_rules').select('first_adjustment_date, cadence_months, applies_until, created_at').eq('lease_id', id).eq('kind', 'cpi').is('superseded_at', null),
  ])
  const readErr = rent.error ?? recurring.error ?? concessions.error ?? others.error ?? notices.error ?? cpi.error
  if (readErr) return { error: readErr }
  // PostgREST may return NUMERIC as a string; the engine refuses anything but a finite number.
  const state: ExtensionState = {
    lease: { ...lease, base_rent_monthly: Number(lease.base_rent_monthly), cam_estimate_monthly: Number(lease.cam_estimate_monthly) },
    rent: (rent.data ?? []).map((r) => ({ ...r, base_rent_monthly: Number(r.base_rent_monthly) })),
    recurring: (recurring.data ?? []).map((r) => ({ ...r, amount_monthly: Number(r.amount_monthly) })),
    concessions: (concessions.data ?? []).map((r) => ({ ...r, value: r.value === null ? null : Number(r.value) })),
    others: (others.data ?? []).map((o) => ({
      status: o.status, start_date: o.start_date, end_date: o.end_date,
      tenant: (o.tenants as unknown as { name: string } | null)?.name ?? 'Another tenant',
    })),
    openNotices: (notices.data ?? []).map((n) => n.critical_date as string),
    cpiRules: (cpi.data ?? []).map((r) => ({
      first_adjustment_date: r.first_adjustment_date, cadence_months: r.cadence_months, applies_until: r.applies_until as string | null,
      entered: easternDate(new Date(r.created_at)),
    })),
  }
  return { state }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Identifies exactly what was reviewed: the stored rows, the terms entered and the resulting plan. */
async function reviewId(state: ExtensionState, input: ExtensionInput, result: { plan: ExtensionPlan; preview: ExtensionPreview }): Promise<string> {
  const sorted = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort()
  const text = JSON.stringify([state.lease, sorted(state.rent), sorted(state.recurring), sorted(state.concessions), input, sorted(result.plan.insert_rent), sorted(result.plan.insert_recurring), result.plan.base_rent_today, result.plan.cam_today, result.preview.next_month, result.preview.past_months, result.preview.open_month, result.preview.cam_change, sorted(result.preview.warnings)])
  return sha256(text)
}

const EXTEND_REFUSALS: Record<string, { status: 404 | 409; error: string }> = {
  lease_not_found: { status: 404, error: 'Lease not found' },
  not_active: { status: 409, error: 'Only an active lease can be extended.' },
  changed: { status: 409, error: 'This lease was changed since you opened it. Reload and check it before extending.' },
  unit_occupied: { status: 409, error: 'Another active or pending lease on this suite overlaps the new term.' },
}

async function handleExtension(c: Context<{ Bindings: Env }>, save: boolean) {
  const parsed = LeaseExtensionSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const id = c.req.param('id') as string
  if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: 'Lease not found' }, 404)
  const db = getDb(c.env)
  const { review_id: reviewed, ...input } = parsed.data
  if (save && !reviewed) return c.json({ error: 'Review the extension before saving it.' }, 422)
  const today = easternDate(new Date())
  const loaded = await loadExtensionState(db, id, today)
  if ('error' in loaded) return dbError(c, loaded.error, 'Failed to read the lease')
  if ('missing' in loaded) return c.json({ error: 'Lease not found' }, 404)
  const { state } = loaded
  const result = planLeaseExtension(state, input, today)
  if ('problem' in result) return c.json({ error: result.problem }, 409)
  const current = await reviewId(state, input, result)
  if (!save) return c.json({ data: { ...result.preview, review_id: current } })
  if (reviewed !== current) return c.json({ error: 'Something on this lease changed after you reviewed it. Go back and review it again.' }, 409)

  const active = (rows: { id: string; superseded_at?: string | null }[]) => rows.filter((r) => !r.superseded_at).map((r) => r.id)
  const { data, error } = await db.rpc('extend_lease', {
    p: {
      lease_id: id,
      expected_end_date: state.lease.end_date,
      expected_base_rent: state.lease.base_rent_monthly,
      expected_cam: state.lease.cam_estimate_monthly,
      expected_rent_ids: active(state.rent),
      expected_recurring_ids: active(state.recurring),
      new_end_date: input.new_end_date,
      effective_date: input.rent_steps[0].effective_start,
      ...result.plan,
      option_notice_date: input.option_notice_date ?? null,
      option_notice_description: input.option_notice_description ?? null,
    },
  })
  if (error) return dbError(c, error, 'Failed to extend the lease; nothing was saved')
  const outcome = String((data as { outcome?: string } | null)?.outcome ?? '')
  if (outcome === 'extended') return c.json({ data: { ...(data as object), preview: result.preview } })
  const refusal = EXTEND_REFUSALS[outcome]
  if (refusal) return c.json({ error: refusal.error }, refusal.status)
  return c.json({ error: 'Failed to extend the lease; nothing was saved' }, 500)
}
leasesRouter.post('/:id/extension/preview', (c) => handleExtension(c, false))
leasesRouter.post('/:id/extension', (c) => handleExtension(c, true))

// ── Change of terms: rent, CAM, free rent or an earlier end (server/lib/lease-change.ts) ──
async function loadChangeState(db: ReturnType<typeof getDb>, id: string): Promise<{ state: ChangeState } | { error: { message: string; code?: string } } | { missing: true }> {
  const { data: lease, error } = await db.from('leases')
    .select('id, status, start_date, end_date, base_rent_monthly, cam_estimate_monthly, autopay_enabled, version').eq('id', id).maybeSingle()
  if (error) return { error }
  if (!lease) return { missing: true }
  const [rent, recurring, concessions, cpi, posted, forward] = await Promise.all([
    db.from('lease_rent_schedule').select('id, effective_start, effective_end, base_rent_monthly, superseded_at').eq('lease_id', id).order('id'),
    db.from('lease_recurring_charges').select('id, type, charge_code, description, amount_monthly, effective_start, effective_end, superseded_at').eq('lease_id', id).order('id'),
    db.from('lease_concessions').select('id, charge_type, period_start, period_end, kind, value, reason, clause_ref, superseded_at').eq('lease_id', id).order('id'),
    db.from('lease_escalation_rules').select('first_adjustment_date, cadence_months, applies_until, created_at').eq('lease_id', id).eq('kind', 'cpi').is('superseded_at', null).order('id'),
    fetchAllPages<ChangeState['posted'][number] & { id: string }>((after) => {
      let q = db.from('charges').select('id, type, amount, idempotency_key, period_start, voided_at').eq('lease_id', id)
      if (after !== null) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id),
    db.from('balance_forwards').select('as_of').eq('lease_id', id).is('voided_at', null).order('as_of', { ascending: false }).limit(1).maybeSingle(),
  ])
  const readErr = rent.error ?? recurring.error ?? concessions.error ?? cpi.error ?? posted.error ?? forward.error
  if (readErr) return { error: readErr }
  return { state: {
    lease: { ...lease, base_rent_monthly: Number(lease.base_rent_monthly), cam_estimate_monthly: Number(lease.cam_estimate_monthly), autopay_enabled: lease.autopay_enabled === true },
    rent: (rent.data ?? []).map((r) => ({ ...r, base_rent_monthly: Number(r.base_rent_monthly) })),
    recurring: (recurring.data ?? []).map((r) => ({ ...r, amount_monthly: Number(r.amount_monthly) })),
    concessions: (concessions.data ?? []).map((r) => ({ ...r, value: r.value === null ? null : Number(r.value) })),
    cpiRules: (cpi.data ?? []).map((r) => ({
      first_adjustment_date: r.first_adjustment_date, cadence_months: r.cadence_months, applies_until: r.applies_until as string | null,
      entered: easternDate(new Date(r.created_at)),
    })),
    posted: posted.data.map((r) => ({ ...r, amount: Number(r.amount) })),
    cutoff: forward.data?.as_of ?? null,
  } }
}

const CHANGE_REFUSALS: Record<string, { status: 404 | 409; error: string }> = {
  lease_not_found: { status: 404, error: 'Lease not found' },
  not_open: { status: 409, error: 'Only an active or pending lease can be changed.' },
  stale: { status: 409, error: 'This lease was changed since you opened it. Reload and check it before changing it.' },
}

async function handleChange(c: Context<{ Bindings: Env }>, save: boolean) {
  const parsed = LeaseChangeSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const id = c.req.param('id') as string
  if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: 'Lease not found' }, 404)
  const { review_id: reviewed, ...input } = parsed.data
  if (save && !reviewed) return c.json({ error: 'Review the change before saving it.' }, 422)
  const db = getDb(c.env)
  const loaded = await loadChangeState(db, id)
  if ('error' in loaded) return dbError(c, loaded.error, 'Failed to read the lease')
  if ('missing' in loaded) return c.json({ error: 'Lease not found' }, 404)
  const { state } = loaded
  const result = planLeaseChange(state, input, easternDate(new Date()))
  if ('problem' in result) return c.json({ error: result.problem }, 409)
  // The rows read (in id order), the terms entered and everything the person was shown.
  const current = await sha256(JSON.stringify([state.lease, state.rent, state.recurring, state.concessions, input, result.plan, result.preview]))
  if (!save) return c.json({ data: { ...result.preview, review_id: current } })
  if (reviewed !== current) return c.json({ error: 'Something on this lease changed after you reviewed it. Go back and review it again.' }, 409)

  const active = (rows: { id: string; superseded_at?: string | null }[]) => rows.filter((r) => !r.superseded_at).map((r) => r.id)
  const { data, error } = await db.rpc('change_lease_terms', { p: {
    ...result.plan, lease_id: id, kind: input.kind, expected_version: state.lease.version, expected_rent_ids: active(state.rent),
    expected_recurring_ids: active(state.recurring), expected_concession_ids: active(state.concessions), end_date: result.preview.end_date,
  } })
  if (error) return dbError(c, error, 'Failed to change the lease; nothing was saved')
  const outcome = String((data as { outcome?: string } | null)?.outcome ?? '')
  if (outcome === 'changed_terms') return c.json({ data })
  const refusal = CHANGE_REFUSALS[outcome]
  if (refusal) return c.json({ error: refusal.error }, refusal.status)
  return c.json({ error: 'Failed to change the lease; nothing was saved' }, 500)
}
leasesRouter.post('/:id/terms/preview', (c) => handleChange(c, false))
leasesRouter.post('/:id/terms', (c) => handleChange(c, true))

// GET /api/leases/:id/notices
leasesRouter.get('/:id/notices', async (c) => {
  const db = getDb(c.env)
  const { data, error } = await db
    .from('tenant_notices')
    .select('*')
    .eq('lease_id', c.req.param('id'))
    .order('sent_date', { ascending: false })
  if (error) return dbError(c, error, 'Failed to load notices')
  return c.json({ data })
})

// POST /api/leases/:id/notices
leasesRouter.post('/:id/notices', async (c) => {
  const raw = await c.req.json()
  const parsed = LeaseNoticeInsertSchema.safeParse(raw)
  if (!parsed.success) return c.json({ error: parsed.error.flatten().fieldErrors }, 422)
  const db = getDb(c.env)
  const { data, error } = await db
    .from('tenant_notices')
    .insert({ ...parsed.data, lease_id: c.req.param('id') })
    .select()
    .single()
  if (error) return dbError(c, error, 'Failed to create notice')
  return c.json({ data }, 201)
})
