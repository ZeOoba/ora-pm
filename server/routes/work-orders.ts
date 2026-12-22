// Work orders, admin side (admin-only: /api/work-orders is not in ADMIN_EXEMPT). FINANCIAL-DECISION CODE
// (refute-gated): the chargeback creates a tenant charge. Every write goes through 0046's functions.
import { Hono, type Context } from 'hono'
import type { z } from 'zod'
import { getDb } from '../db/client'
import { dbError } from '../lib/api-error'
import { glRuleMessage, isUuid, ledgerToday } from '../lib/gl'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import {
  STATUSES, TRANSITIONS, ScheduleCreateSchema, ScheduleRunSchema, ScheduleUpdateSchema, WoApproveSchema, WoChargeSchema, WoCostSchema,
  WoCreateSchema, WoDifferentSchema, WoLinkBillSchema, WoNoteSchema, WoSettingsSchema, WoUpdateSchema, WoVoidSchema,
  approvalNeeded, draftTenantMessage, draftVendorMessage, nextOccurrence, schedulePlanHash, suggestPayer, timingFlags, updatePatch, vendorWarnings,
  type Cadence, type Payer, type Provision, type Urgency, type WoCategory, type WoStatus,
} from '../lib/work-orders'

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string }
type Ctx = Context<{ Bindings: Env }>
type DbErr = { message: string; code?: string }

export const workOrdersRouter = new Hono<{ Bindings: Env }>()

const WO_SELECT = [
  'id', 'number', 'property_id', 'unit_id', 'lease_id', 'tenant_id', 'opened_by_kind', 'opened_by', 'title', 'description', 'access_notes',
  'category', 'requested_urgency', 'urgency', 'status', 'tenant_visible', 'vendor_id', 'assignee', 'scheduled_start', 'scheduled_end',
  'estimate_cents', 'approved_cents', 'approved_by', 'approved_at', 'payer', 'payer_reason', 'cost_cents', 'respond_by', 'complete_by',
  'responded_at', 'completed_at', 'closed_at', 'schedule_id', 'schedule_due_on', 'version', 'created_at',
  'properties(name, address, city, state)', 'units(suite)', 'tenants(name)', 'vendors(name, coi_expires_on, w9_received_on)',
].join(', ')

type WoRow = {
  id: string; number: number; property_id: string; unit_id: string | null; lease_id: string | null; tenant_id: string | null
  title: string; description: string; access_notes: string | null; category: WoCategory; urgency: Urgency; status: WoStatus
  vendor_id: string | null; scheduled_start: string | null; scheduled_end: string | null
  estimate_cents: number | null; approved_cents: number | null; cost_cents: number; payer: Payer
  respond_by: string | null; complete_by: string; responded_at: string | null; completed_at: string | null; version: number
  properties: { name: string; address: string | null; city: string | null; state: string | null } | null
  units: { suite: string } | null
  tenants: { name: string } | null
  vendors: { name: string; coi_expires_on: string | null; w9_received_on: string | null } | null
}

/** A rule the database refused is shown as written: 404 not found, 409 already done or changed, else 422. */
function writeError(c: Ctx, err: DbErr, publicMsg: string) {
  const rule = glRuleMessage(err)
  if (!rule) return dbError(c, err, publicMsg)
  return c.json({ error: rule }, err.code === 'P0002' ? 404 : err.code === '23505' ? 409 : 422)
}

async function parse<S extends z.ZodTypeAny>(c: Ctx, schema: S): Promise<{ ok: true; data: z.output<S> } | { ok: false; res: Response }> {
  let raw: unknown
  try { raw = await c.req.json() } catch { raw = undefined }
  const r = schema.safeParse(raw)
  if (r.success) return { ok: true, data: r.data }
  const f = r.error.flatten()
  return { ok: false, res: c.json({ error: Object.keys(f.fieldErrors).length ? f.fieldErrors : f.formErrors.join('; ') }, 422) }
}

const noActor = (c: Ctx) => c.json({ error: 'Sign in with an email address to change work orders' }, 403)
const notFound = (c: Ctx) => c.json({ error: 'Work order not found' }, 404)
const dateIn = (iso: string) => ledgerToday(new Date(iso))

const paperwork = (w: WoRow, today: string) =>
  w.vendors ? vendorWarnings(w.vendors, today, w.scheduled_start && w.status === 'scheduled' ? dateIn(w.scheduled_start) : null) : []

function derive(w: WoRow, limit: number | null, now: Date) {
  return { ...w, ...timingFlags(w, now), approval_needed_cents: approvalNeeded(w, limit), vendor_warnings: paperwork(w, ledgerToday(now)) }
}

async function approvalLimit(db: ReturnType<typeof getDb>): Promise<{ limit: number | null; error: DbErr | null }> {
  const { data, error } = await db.from('work_order_settings').select('approval_limit_cents').eq('id', true).single()
  return { limit: (data as { approval_limit_cents: number | null } | null)?.approval_limit_cents ?? null, error }
}

// GET /?status=open|all|<status>&property_id=
workOrdersRouter.get('/', async (c) => {
  const db = getDb(c.env)
  const status = c.req.query('status') ?? 'open'
  const propertyId = c.req.query('property_id')
  if (status !== 'open' && status !== 'all' && !(STATUSES as readonly string[]).includes(status)) return c.json({ error: 'Unknown status' }, 422)
  if (propertyId && !isUuid(propertyId)) return c.json({ error: 'property_id must be a uuid' }, 422)
  const wanted = status === 'all' ? [...STATUSES] : status === 'open' ? STATUSES.filter((s) => s !== 'closed' && s !== 'cancelled') : [status]
  const [rows, { limit, error }] = await Promise.all([
    fetchAllPages<WoRow>((after) => {
      let q = db.from('work_orders').select(WO_SELECT).in('status', wanted)
      if (propertyId) q = q.eq('property_id', propertyId)
      if (after) q = q.gt('id', after)
      return q.order('id').limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: WoRow[] | null; error: DbErr | null }>
    }, (r) => r.id),
    approvalLimit(db),
  ])
  if (rows.error || error) return dbError(c, (rows.error ?? error)!, 'Failed to load work orders')
  const now = new Date()
  const data = rows.data.map((w) => derive(w, limit, now)).sort((a, b) => b.number - a.number)
  return c.json({ data, total: data.length })
})

// GET /options: the pickers' properties, units, current leases and active vendors
workOrdersRouter.get('/options', async (c) => {
  const db = getDb(c.env)
  type Id = { id: string }
  const [properties, units, leases, vendors] = await Promise.all([
    fetchAllPages<Id>((after) => {
      const q = db.from('properties').select('id, name')
      return (after ? q.gt('id', after) : q).order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id),
    fetchAllPages<Id>((after) => {
      const q = db.from('units').select('id, property_id, suite')
      return (after ? q.gt('id', after) : q).order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id),
    fetchAllPages<Id>((after) => {
      const q = db.from('leases').select('id, unit_id, tenant_id, status, tenants(name)').eq('status', 'active')
      return (after ? q.gt('id', after) : q).order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id),
    fetchAllPages<Id>((after) => {
      const q = db.from('vendors').select('id, name, trade, coi_expires_on, w9_received_on').eq('is_active', true)
      return (after ? q.gt('id', after) : q).order('id').limit(POSTGREST_MAX_ROWS)
    }, (r) => r.id),
  ])
  const error = properties.error ?? units.error ?? leases.error ?? vendors.error
  if (error) return dbError(c, error, 'Failed to load the lists')
  const today = ledgerToday()
  type V = { id: string; name: string; coi_expires_on: string | null; w9_received_on: string | null }
  return c.json({ data: {
    properties: properties.data, units: units.data, leases: leases.data,
    vendors: (vendors.data as V[]).map((v) => ({ ...v, warnings: vendorWarnings(v, today) })),
  } })
})

// ── Settings ───────────────────────────────────────────────────────────────────────────────────
workOrdersRouter.get('/settings', async (c) => {
  const { data, error } = await getDb(c.env).from('work_order_settings').select('*').eq('id', true).single()
  if (error) return dbError(c, error, 'Failed to load settings')
  return c.json({ data })
})

workOrdersRouter.put('/settings', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const p = await parse(c, WoSettingsSchema)
  if (!p.ok) return p.res
  const { approval_limit, ...hours } = p.data
  const { data, error } = await getDb(c.env).from('work_order_settings')
    .update({ ...hours, approval_limit_cents: approval_limit, updated_by: by, updated_at: new Date().toISOString() }).eq('id', true).select().single()
  if (error) return dbError(c, error, 'Failed to save settings')
  return c.json({ data })
})

// ── Preventive maintenance ─────────────────────────────────────────────────────────────────────
type ScheduleRow = Cadence & { id: string; title: string; ends_on: string | null; active_from: string; is_active: boolean }

const loadSchedules = (db: ReturnType<typeof getDb>) => fetchAllPages<ScheduleRow>((after) => {
  const q = db.from('work_order_schedules').select('*, properties(name), units(suite), vendors(name)')
  return (after ? q.gt('id', after) : q).order('id').limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: ScheduleRow[] | null; error: DbErr | null }>
}, (r) => r.id)

workOrdersRouter.get('/schedules', async (c) => {
  const { data, error } = await loadSchedules(getDb(c.env))
  if (error) return dbError(c, error, 'Failed to load schedules')
  const today = ledgerToday()
  return c.json({ data: data.map((s) => ({ ...s, next_due_on: s.is_active ? nextOccurrence(s, s.active_from > today ? s.active_from : today) : null })) })
})

workOrdersRouter.post('/schedules', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const p = await parse(c, ScheduleCreateSchema)
  if (!p.ok) return p.res
  const { estimate, ...s } = p.data
  const db = getDb(c.env)
  // active_from is left out: the database sets it to today, so past dates are never created in a burst.
  const { data, error } = await db.from('work_order_schedules').insert({ ...s, estimate_cents: estimate ?? null, created_by: by, updated_by: by }).select('id').single()
  if (error) {
    if (error.code === '23505') {
      const prior = await db.from('work_order_schedules').select('id, title, description, property_id, unit_id, every_n, every_unit, first_due_on').eq('request_id', s.request_id).maybeSingle()
      const p0 = prior.data
      if (p0 && p0.title === s.title && p0.description === s.description && p0.property_id === s.property_id && p0.unit_id === (s.unit_id ?? null)
        && p0.every_n === s.every_n && p0.every_unit === s.every_unit && p0.first_due_on === s.first_due_on) return c.json({ data: { id: p0.id } })
      return c.json({ error: 'This form was already sent; reload the page and start again' }, 409)
    }
    return writeError(c, error, 'Failed to add the schedule')
  }
  return c.json({ data }, 201)
})

// POST /schedules/run {} previews what is due; { apply: true, expected_plan_hash } creates it.
workOrdersRouter.post('/schedules/run', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const p = await parse(c, ScheduleRunSchema)
  if (!p.ok) return p.res
  const db = getDb(c.env)
  const today = ledgerToday()
  const [due, schedules] = await Promise.all([db.rpc('wo_due_occurrences', { p_as_of: today }), loadSchedules(db)])
  if (due.error || schedules.error) return writeError(c, (due.error ?? schedules.error)!, 'Failed to work out what is due')
  const rows = (due.data ?? []) as { schedule_id: string; due_on: string }[]
  if (rows.length >= POSTGREST_MAX_ROWS) return c.json({ error: 'Too many visits are due at once; pause some schedules first' }, 422)
  const titles = new Map(schedules.data.map((s) => [s.id, s.title]))
  const plan = { rows: rows.map((r) => ({ ...r, title: titles.get(r.schedule_id) ?? '' })), plan_hash: await schedulePlanHash(rows) }
  if (!p.data.apply) return c.json({ data: { ...plan, created: 0 } })
  if (p.data.expected_plan_hash !== plan.plan_hash) return c.json({ error: 'The maintenance due has changed; check the new list', data: { ...plan, created: 0 } }, 409)
  const { data, error } = await db.rpc('wo_run_schedules', { p_as_of: today, p_expected: rows.length, p_actor: by })
  if (error) return writeError(c, error, 'Failed to create the work orders')
  return c.json({ data: { ...plan, created: data as number } })
})

workOrdersRouter.put('/schedules/:id', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'Schedule not found' }, 404)
  const p = await parse(c, ScheduleUpdateSchema)
  if (!p.ok) return p.res
  const { estimate, vendor_id, ends_on, ...s } = p.data
  const db = getDb(c.env)
  const current = await db.from('work_order_schedules').select('first_due_on').eq('id', id).maybeSingle()
  if (current.error) return dbError(c, current.error, 'Failed to load the schedule')
  if (!current.data) return c.json({ error: 'Schedule not found' }, 404)
  if (ends_on && ends_on < current.data.first_due_on) return c.json({ error: { ends_on: ['Must be on or after the first date'] } }, 422)
  const { data, error } = await db.from('work_order_schedules')
    .update({ ...s, vendor_id: vendor_id ?? null, ends_on: ends_on ?? null, estimate_cents: estimate ?? null, updated_by: by }).eq('id', id).select('id').single()
  if (error) return writeError(c, error, 'Failed to save the schedule')
  return c.json({ data })
})

// ── One work order ─────────────────────────────────────────────────────────────────────────────
async function loadOrder(db: ReturnType<typeof getDb>, id: string): Promise<{ data: WoRow | null; error: DbErr | null }> {
  const { data, error } = await db.from('work_orders').select(WO_SELECT).eq('id', id).maybeSingle()
  return { data: data as unknown as WoRow | null, error }
}

workOrdersRouter.post('/', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const p = await parse(c, WoCreateSchema)
  if (!p.ok) return p.res
  const b = p.data
  const { data, error } = await getDb(c.env).rpc('wo_create', {
    p_request_id: b.request_id, p_property_id: b.property_id, p_unit_id: b.unit_id ?? null, p_lease_id: b.lease_id ?? null, p_title: b.title,
    p_description: b.description, p_access_notes: b.access_notes || null, p_category: b.category, p_urgency: b.urgency,
    p_tenant_visible: b.share_with_tenant, p_photos: b.photos ?? null, p_actor: by, p_tenant_id: null,
  })
  if (error) return writeError(c, error, 'Failed to open the work order')
  return c.json({ data: { id: data as string } }, 201)
})

workOrdersRouter.get('/:id', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return notFound(c)
  const db = getDb(c.env)
  const order = await loadOrder(db, id)
  if (order.error) return dbError(c, order.error, 'Failed to load the work order')
  const w = order.data
  if (!w) return notFound(c)

  type Lease = { id: string; unit_id: string; tenant_id: string; status: string; start_date: string; end_date: string; tenants: { name: string } | null }
  type Event = { id: string; seq: number }
  const leaseQuery = () => {
    const q = db.from('leases').select('id, unit_id, tenant_id, status, start_date, end_date, tenants(name), units!inner(suite, property_id)').eq('units.property_id', w.property_id)
    const unit = w.unit_id ? q.eq('unit_id', w.unit_id) : q
    return (w.tenant_id ? unit.eq('tenant_id', w.tenant_id) : unit).order('end_date', { ascending: false }).limit(200)
  }
  const [events, photos, costs, charges, leases, provisions, { limit, error: limitError }] = await Promise.all([
    db.from('work_order_events').select('id, seq, at, actor_kind, actor, kind, from_status, to_status, note, details, visible_to_tenant')
      .eq('work_order_id', id).order('seq', { ascending: false }).limit(POSTGREST_MAX_ROWS),
    db.from('work_order_photos').select('id, file_name, content_type, size_bytes, caption, added_by_kind, added_by, created_at').eq('work_order_id', id).order('created_at').order('id'),
    db.from('work_order_costs').select('id, vendor_id, cost_date, amount_cents, invoice_number, description, bill_id, created_by, created_at, voided_at, void_reason, vendors(name)')
      .eq('work_order_id', id).order('created_at').order('id'),
    db.from('work_order_charges').select('id, attempt, charge_id, lease_id, amount_cents, over_cost_reason, created_by, created_at, charges(due_date, description, voided_at, void_reason)')
      .eq('work_order_id', id).order('attempt'),
    leaseQuery(),
    w.lease_id
      ? db.from('lease_provisions').select('category, summary, clause_ref, page_ref').eq('lease_id', w.lease_id).in('category', ['maintenance_split', 'hvac']).order('category').order('id')
      : Promise.resolve({ data: [], error: null }),
    approvalLimit(db),
  ])
  const error = events.error ?? photos.error ?? costs.error ?? charges.error ?? leases.error ?? provisions.error ?? limitError
  if (error) return dbError(c, error, 'Failed to load the work order')

  const chargeRows = (charges.data ?? []) as unknown as { amount_cents: number; charges: { voided_at: string | null } | null }[]
  const live = chargeRows.find((r) => r.charges && r.charges.voided_at === null)
  const draft = {
    ...w, property: w.properties ?? { name: '', address: null, city: null, state: null },
    suite: w.units?.suite ?? null, tenant: w.tenants?.name ?? null, vendor: w.vendors?.name ?? null,
  }
  return c.json({ data: {
    work_order: derive(w, limit, new Date()),
    allowed_moves: TRANSITIONS[w.status],
    approval_limit_cents: limit,
    events: (events.data ?? []) as Event[],
    events_truncated: (events.data?.length ?? 0) >= POSTGREST_MAX_ROWS,
    photos: photos.data ?? [],
    costs: costs.data ?? [],
    charges: chargeRows,
    next_charge_attempt: chargeRows.length + 1,
    charge_exceeds_cost: !!live && live.amount_cents > w.cost_cents,
    leases: (leases.data ?? []) as unknown as Lease[],
    payer_suggestion: suggestPayer(w.category, (provisions.data ?? []) as Provision[]),
    drafts: { vendor: draftVendorMessage(draft), tenant: w.tenant_id ? draftTenantMessage(draft) : null },
  } })
})

workOrdersRouter.post('/:id/update', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const id = c.req.param('id')
  if (!isUuid(id)) return notFound(c)
  const p = await parse(c, WoUpdateSchema)
  if (!p.ok) return p.res
  const b = p.data
  const patch = updatePatch(b)
  if (Object.keys(patch).length === 0) return c.json({ error: 'Nothing to change' }, 422)
  const db = getDb(c.env)

  // Giving work to a vendor, or booking their visit, with paperwork missing needs a second yes.
  if ((b.vendor_id || b.scheduled_start) && !b.acknowledge_warnings) {
    const order = await loadOrder(db, id)
    if (order.error) return dbError(c, order.error, 'Failed to load the work order')
    if (!order.data) return notFound(c)
    const vendorId = b.vendor_id === undefined ? order.data.vendor_id : b.vendor_id
    if (vendorId) {
      const { data: vendor, error } = await db.from('vendors').select('name, coi_expires_on, w9_received_on').eq('id', vendorId).maybeSingle()
      if (error) return dbError(c, error, 'Failed to load the vendor')
      if (!vendor) return c.json({ error: 'Vendor not found' }, 422)
      const visitOn = b.scheduled_start ?? order.data.scheduled_start
      const warnings = vendorWarnings(vendor, ledgerToday(), visitOn ? dateIn(visitOn) : null)
      if (warnings.length) return c.json({ error: warnings.join(' '), code: 'vendor_paperwork', warnings }, 409)
    }
  }
  const { data, error } = await db.rpc('wo_update', {
    p_id: id, p_version: b.version, p_patch: patch, p_note: b.note || null, p_note_visible: b.note_visible_to_tenant, p_actor: by,
  })
  if (error) return writeError(c, error, 'Failed to save the work order')
  return c.json({ data: { version: data as number } })
})

// Approves up to amount_cents: the figure the page showed, checked again by the database.
workOrdersRouter.post('/:id/approve', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const id = c.req.param('id')
  if (!isUuid(id)) return notFound(c)
  const p = await parse(c, WoApproveSchema)
  if (!p.ok) return p.res
  const { data, error } = await getDb(c.env).rpc('wo_update', {
    p_id: id, p_version: p.data.version, p_patch: { approved_cents: p.data.amount_cents }, p_note: p.data.note || null, p_note_visible: false, p_actor: by,
  })
  if (error) return writeError(c, error, 'Failed to approve the amount')
  return c.json({ data: { version: data as number } })
})

workOrdersRouter.post('/:id/notes', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const id = c.req.param('id')
  if (!isUuid(id)) return notFound(c)
  const p = await parse(c, WoNoteSchema)
  if (!p.ok) return p.res
  const { error } = await getDb(c.env).rpc('wo_add_note', {
    p_id: id, p_note: p.data.note, p_visible: p.data.visible_to_tenant, p_photos: p.data.photos ?? null, p_actor: by,
  })
  if (error) return writeError(c, error, 'Failed to add the note')
  return c.json({ data: { ok: true } }, 201)
})

workOrdersRouter.post('/:id/costs', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const id = c.req.param('id')
  if (!isUuid(id)) return notFound(c)
  const p = await parse(c, WoCostSchema)
  if (!p.ok) return p.res
  const b = p.data
  const { data, error } = await getDb(c.env).rpc('wo_add_cost', {
    p_id: id, p_request_id: b.request_id, p_vendor_id: b.vendor_id ?? null, p_cost_date: b.cost_date, p_amount_cents: b.amount,
    p_invoice_number: b.invoice_number || null, p_description: b.description, p_actor: by,
  })
  if (error) return writeError(c, error, 'Failed to record the cost')
  return c.json({ data: { id: data as string } }, 201)
})

workOrdersRouter.post('/:id/costs/:costId/void', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const { id, costId } = c.req.param()
  if (!isUuid(id) || !isUuid(costId)) return c.json({ error: 'Cost not found' }, 404)
  const p = await parse(c, WoVoidSchema)
  if (!p.ok) return p.res
  const { error } = await getDb(c.env).rpc('wo_void_cost', { p_id: id, p_cost_id: costId, p_reason: p.data.reason, p_actor: by })
  if (error) return writeError(c, error, 'Failed to void the cost')
  return c.json({ data: { ok: true } })
})

// ── The bill that pays a cost (0046, 0050) ─────────────────────────────────────────────────────
workOrdersRouter.get('/:id/bills', async (c) => {
  const id = c.req.param('id')
  if (!isUuid(id)) return notFound(c)
  const { data, error } = await getDb(c.env).rpc('wo_bill_match_list', { p_work_order_id: id, p_bill_id: null })
  if (error) return dbError(c, error, 'Failed to load bills')
  return c.json({ data })
})

workOrdersRouter.post('/:id/costs/:costId/bill', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const { id, costId } = c.req.param()
  if (!isUuid(id) || !isUuid(costId)) return c.json({ error: 'Cost not found' }, 404)
  const p = await parse(c, WoLinkBillSchema)
  if (!p.ok) return p.res
  const db = getDb(c.env)
  const cost = await db.from('work_order_costs').select('id').eq('id', costId).eq('work_order_id', id).maybeSingle()
  if (cost.error) return dbError(c, cost.error, 'Failed to load the cost')
  if (!cost.data) return c.json({ error: 'Cost not found' }, 404)
  const { error } = await db.rpc('wo_link_bill', { p_cost_id: costId, p_bill_id: p.data.bill_id, p_actor: by })
  if (error) return writeError(c, error, 'Failed to link the bill')
  return c.json({ data: { ok: true } })
})

workOrdersRouter.post('/:id/different-bill', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const id = c.req.param('id')
  if (!isUuid(id)) return notFound(c)
  const p = await parse(c, WoDifferentSchema)
  if (!p.ok) return p.res
  const { error } = await getDb(c.env).rpc('wo_mark_different', { p_work_order_id: id, p_bill_id: p.data.bill_id, p_reason: p.data.reason, p_actor: by })
  if (error) return writeError(c, error, 'Failed to save')
  return c.json({ data: { ok: true } })
})

// Creates the tenant charge. `attempt` (next_charge_attempt from GET /:id) makes a retry safe.
workOrdersRouter.post('/:id/charge', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const id = c.req.param('id')
  if (!isUuid(id)) return notFound(c)
  const p = await parse(c, WoChargeSchema)
  if (!p.ok) return p.res
  const b = p.data
  const { data, error } = await getDb(c.env).rpc('wo_charge_tenant', {
    p_id: id, p_attempt: b.attempt, p_lease_id: b.lease_id, p_amount_cents: b.amount, p_due_date: b.due_date, p_description: b.description,
    p_over_cost_reason: b.over_cost_reason || null, p_actor: by,
  })
  if (error) return writeError(c, error, 'Failed to charge the tenant')
  return c.json({ data: { charge_id: data as string } }, 201)
})

workOrdersRouter.post('/:id/charge/:chargeId/void', async (c) => {
  const by = c.get('adminEmail')
  if (!by) return noActor(c)
  const { id, chargeId } = c.req.param()
  if (!isUuid(id) || !isUuid(chargeId)) return c.json({ error: 'Charge not found' }, 404)
  const p = await parse(c, WoVoidSchema)
  if (!p.ok) return p.res
  const { error } = await getDb(c.env).rpc('wo_void_charge', { p_id: id, p_charge_id: chargeId, p_reason: p.data.reason, p_actor: by })
  if (error) return writeError(c, error, 'Failed to void the charge')
  return c.json({ data: { ok: true } })
})
