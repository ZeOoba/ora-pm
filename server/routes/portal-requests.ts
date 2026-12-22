// Work requests, tenant side (mounted at /api/portal/requests). Same isolation as portal.ts: every
// handler first resolves the caller's own tenant row from the JWT, then reads or writes only rows of
// that tenant that are shared with it (tenant_visible). 0046's functions check the pair again.
//
// A tenant sees: the request, its status and visit time, its own photo list, and notes marked for it.
// Never: internal notes, how to get in (an administrator may record a key code there), vendors, estimates,
// costs, approvals, who pays, or an administrator's email.
import { Hono, type Context } from 'hono'
import type { z } from 'zod'
import { getDb } from '../db/client'
import { tenantAuthMiddleware } from '../middleware/tenant-auth'
import { dbError } from '../lib/api-error'
import { glRuleMessage, isUuid } from '../lib/gl'
import { fetchAllPages, POSTGREST_MAX_ROWS } from '../lib/postgrest-paging'
import { checkRateLimit } from '../lib/rate-limit'
import { PortalCancelSchema, PortalNoteSchema, PortalRequestSchema, type WoStatus } from '../lib/work-orders'
import type { Env } from '../index'

type Ctx = Context<{ Bindings: Env }>

export const portalRequestsRouter = new Hono<{ Bindings: Env }>()
portalRequestsRouter.use('/*', tenantAuthMiddleware)

// Add a column here deliberately, with the page that needs it (as PORTAL_LEASE_SELECT).
export const PORTAL_REQUEST_SELECT =
  'id, number, title, description, category, urgency, status, opened_by_kind, unit_id, scheduled_start, scheduled_end, completed_at, created_at, properties(name), units(suite)'
type RequestRow = { id: string; number: number; status: WoStatus; opened_by_kind: string; scheduled_start: string | null; scheduled_end: string | null }

/** An old visit time is not shown once the visit is no longer booked. */
function shown({ opened_by_kind, ...r }: RequestRow) {
  const booked = r.status === 'scheduled' || r.status === 'in_progress'
  return { ...r, scheduled_start: booked ? r.scheduled_start : null, scheduled_end: booked ? r.scheduled_end : null, can_cancel: opened_by_kind === 'tenant' && (r.status === 'new' || r.status === 'triaged') }
}

/** Every message these functions raise is written for the tenant; anything else is a plain 500. */
function writeError(c: Ctx, err: { message: string; code?: string }, publicMsg: string) {
  const rule = glRuleMessage(err)
  if (!rule) return dbError(c, err, publicMsg)
  return c.json({ error: rule }, err.code === 'P0002' ? 404 : err.code === '23505' ? 409 : 422)
}

async function parse<S extends z.ZodTypeAny>(c: Ctx, schema: S): Promise<{ ok: true; data: z.output<S> } | { ok: false; res: Response }> {
  let raw: unknown
  try { raw = await c.req.json() } catch { raw = undefined }
  const r = schema.safeParse(raw)
  if (r.success) return { ok: true, data: r.data }
  const fields = Object.keys(r.error.flatten().fieldErrors)
  return { ok: false, res: c.json({ error: fields.length ? `Please check: ${fields.join(', ').replace(/_/g, ' ')}` : 'Please check the form' }, 422) }
}

/** 30 requests, notes and cancellations an hour per signed-in user. */
async function throttled(c: Ctx): Promise<Response | null> {
  const { allowed } = await checkRateLimit(c.env.RATE_LIMIT_KV, c.get('tenantUserId'), { scope: 'portal-requests', maxCalls: 30, windowMs: 3_600_000 })
  return allowed ? null : c.json({ error: 'Too many messages in the last hour. For an emergency, please call.' }, 429)
}

// GET /api/portal/requests
portalRequestsRouter.get('/', async (c) => {
  const db = getDb(c.env)
  const { data: tenant, error: tenantErr } = await db.from('tenants').select('id').eq('auth_user_id', c.get('tenantUserId')).single()
  if (tenantErr) return c.json({ error: 'DB error' }, 500)
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404)
  const { data, error } = await fetchAllPages<RequestRow>((after) => {
    const q = db.from('work_orders').select(PORTAL_REQUEST_SELECT).eq('tenant_id', tenant.id).eq('tenant_visible', true)
    return (after ? q.gt('id', after) : q).order('id').limit(POSTGREST_MAX_ROWS) as unknown as PromiseLike<{ data: RequestRow[] | null; error: { message: string } | null }>
  }, (r) => r.id)
  if (error) return dbError(c, error, 'Failed to load your requests')
  return c.json({ data: data.map(shown).sort((a, b) => b.number - a.number) })
})

// GET /api/portal/requests/places — the caller's own active leases, to say where the problem is
portalRequestsRouter.get('/places', async (c) => {
  const db = getDb(c.env)
  const { data: tenant, error: tenantErr } = await db.from('tenants').select('id').eq('auth_user_id', c.get('tenantUserId')).single()
  if (tenantErr) return c.json({ error: 'DB error' }, 500)
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404)
  const { data, error } = await db.from('leases').select('id, units(suite, properties(name))').eq('tenant_id', tenant.id).eq('status', 'active').order('id')
  if (error) return dbError(c, error, 'Failed to load your spaces')
  return c.json({ data: data ?? [] })
})

// GET /api/portal/requests/:id
portalRequestsRouter.get('/:id', async (c) => {
  const db = getDb(c.env)
  const { data: tenant, error: tenantErr } = await db.from('tenants').select('id').eq('auth_user_id', c.get('tenantUserId')).single()
  if (tenantErr) return c.json({ error: 'DB error' }, 500)
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404)
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'Request not found' }, 404)
  const { data: request, error } = await db.from('work_orders').select(PORTAL_REQUEST_SELECT)
    .eq('id', id).eq('tenant_id', tenant.id).eq('tenant_visible', true).maybeSingle()
  if (error) return dbError(c, error, 'Failed to load the request')
  if (!request) return c.json({ error: 'Request not found' }, 404)
  const [events, photos] = await Promise.all([
    db.from('work_order_events').select('id, at, actor_kind, kind, to_status, note').eq('work_order_id', id).eq('visible_to_tenant', true).order('seq', { ascending: false }).limit(200),
    db.from('work_order_photos').select('id, file_name, caption, created_at').eq('work_order_id', id).eq('added_by_kind', 'tenant').order('created_at').order('id'),
  ])
  if (events.error || photos.error) return dbError(c, (events.error ?? photos.error)!, 'Failed to load the request')
  return c.json({ data: {
    request: shown(request as unknown as RequestRow),
    updates: (events.data ?? []).map((e: { id: string; at: string; actor_kind: string; to_status: string | null; note: string | null }) =>
      ({ id: e.id, at: e.at, by_you: e.actor_kind === 'tenant', status: e.to_status, note: e.note })),
    photos: photos.data ?? [],
  } })
})

// POST /api/portal/requests
portalRequestsRouter.post('/', async (c) => {
  const db = getDb(c.env)
  const { data: tenant, error: tenantErr } = await db.from('tenants').select('id, name').eq('auth_user_id', c.get('tenantUserId')).single()
  if (tenantErr) return c.json({ error: 'DB error' }, 500)
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404)
  const limited = await throttled(c)
  if (limited) return limited
  const p = await parse(c, PortalRequestSchema)
  if (!p.ok) return p.res
  const b = p.data
  // The lease must be the caller's own and active; it alone decides the property and unit.
  const { data: lease, error: leaseErr } = await db.from('leases').select('id, unit_id').eq('id', b.lease_id).eq('tenant_id', tenant.id).eq('status', 'active').maybeSingle()
  if (leaseErr) return dbError(c, leaseErr, 'Failed to load your lease')
  if (!lease) return c.json({ error: 'Lease not found' }, 404)
  const { data, error } = await db.rpc('wo_create', {
    p_request_id: b.request_id, p_property_id: null, p_unit_id: b.where === 'my_unit' ? lease.unit_id : null, p_lease_id: lease.id, p_title: b.title,
    p_description: b.description, p_access_notes: b.access_notes || null, p_category: b.category, p_urgency: b.urgency,
    p_tenant_visible: true, p_photos: b.photos ?? null, p_actor: tenant.name, p_tenant_id: tenant.id,
  })
  if (error) return writeError(c, error, 'Failed to send your request')
  return c.json({ data: { id: data as string } }, 201)
})

// POST /api/portal/requests/:id/notes
portalRequestsRouter.post('/:id/notes', async (c) => {
  const db = getDb(c.env)
  const { data: tenant, error: tenantErr } = await db.from('tenants').select('id, name').eq('auth_user_id', c.get('tenantUserId')).single()
  if (tenantErr) return c.json({ error: 'DB error' }, 500)
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404)
  const limited = await throttled(c)
  if (limited) return limited
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'Request not found' }, 404)
  const p = await parse(c, PortalNoteSchema)
  if (!p.ok) return p.res
  const { error } = await db.rpc('wo_tenant_action', { p_id: id, p_tenant_id: tenant.id, p_action: 'note', p_note: p.data.note, p_photos: p.data.photos ?? null, p_actor: tenant.name })
  if (error) return writeError(c, error, 'Failed to send your note')
  return c.json({ data: { ok: true } }, 201)
})

// POST /api/portal/requests/:id/cancel — only while nobody has been assigned
portalRequestsRouter.post('/:id/cancel', async (c) => {
  const db = getDb(c.env)
  const { data: tenant, error: tenantErr } = await db.from('tenants').select('id, name').eq('auth_user_id', c.get('tenantUserId')).single()
  if (tenantErr) return c.json({ error: 'DB error' }, 500)
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404)
  const limited = await throttled(c)
  if (limited) return limited
  const id = c.req.param('id')
  if (!isUuid(id)) return c.json({ error: 'Request not found' }, 404)
  const p = await parse(c, PortalCancelSchema)
  if (!p.ok) return p.res
  const { error } = await db.rpc('wo_tenant_action', { p_id: id, p_tenant_id: tenant.id, p_action: 'cancel', p_note: p.data.note || null, p_photos: null, p_actor: tenant.name })
  if (error) return writeError(c, error, 'Failed to cancel your request')
  return c.json({ data: { ok: true } })
})
