/// <reference types="node" />
// Work orders end to end on the real schema: admin API, tenant isolation, chargeback, schedules, and the
// two TypeScript mirrors of SQL rules (status moves, schedule dates).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { localToken } from '../../demo/adapter/supabase'
import { portalRequestsRouter } from '../../server/routes/portal-requests'
import type { Env } from '../../server/index'
import { ledgerToday } from '../../server/lib/gl'
import { STATUSES, TRANSITIONS, occurrence, type Cadence } from '../../server/lib/work-orders'

let sb: PgliteSupabase
const portalApp = new Hono<{ Bindings: Env }>()
portalApp.route('/api/portal/requests', portalRequestsRouter)
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())

type Party = { user: { id: string; email: string }; tenant: string; lease: string; unit: string; property: string }
let A: Party; let B: Party; let vendor: string; let badVendor: string
const uuid = () => crypto.randomUUID()
const day = (n: number) => new Date(Date.parse(`${ledgerToday()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

async function row(table: string, values: Record<string, unknown>): Promise<string> {
  const { data, error } = await sb.client.from(table).insert(values).select('id').single()
  expect(error, table).toBeNull()
  return data!.id as string
}
async function party(n: string, property: string): Promise<Party> {
  const user = { id: uuid(), email: `tenant-${n}@example.com` }
  await sb.pg.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [user.id, user.email])
  const unit = await row('units', { property_id: property, suite: n, sf: 1000 })
  const tenant = await row('tenants', { name: `Tenant ${n}`, auth_user_id: user.id })
  const lease = await row('leases', { unit_id: unit, tenant_id: tenant, status: 'active', start_date: '2025-01-01', end_date: '2030-12-31', base_rent_monthly: 1000 })
  return { user, tenant, lease, unit, property }
}
beforeEach(async () => {
  await sb.reset()
  const property = await row('properties', { name: 'Sample Park', address: '1 Sample Way', city: 'Sampleton', state: 'OH' })
  A = await party('A', property); B = await party('B', property)
  vendor = await row('vendors', { name: 'Sample Plumbing', coi_expires_on: day(400), w9_received_on: '2026-01-05' })
  badVendor = await row('vendors', { name: 'Sample Roofing', coi_expires_on: day(-1) })
  await admin('/settings', { ...HOURS, approval_limit: '500.00' }, 200, 'PUT')
})
const HOURS = {
  emergency_respond_hours: 2, emergency_complete_hours: 24, urgent_respond_hours: 24, urgent_complete_hours: 72,
  routine_respond_hours: 48, routine_complete_hours: 240, low_respond_hours: 120, low_complete_hours: 720,
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are asserted field by field
type Json = any
async function admin(path: string, body?: unknown, want = 200, method?: string): Promise<Json> {
  const res = await sb.request(`/api/work-orders${path}`, { body, method })
  const json = await res.json()
  expect(res.status, JSON.stringify(json)).toBe(want)
  return json
}
async function portal(p: Party | null, path: string, body?: unknown, want = 200): Promise<Json> {
  const res = await portalApp.request(`/api/portal/requests${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...(p ? { Authorization: `Bearer ${localToken(p.user)}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, sb.env)
  const json = await res.json()
  expect(res.status, JSON.stringify(json)).toBe(want)
  return json
}
const ask = (p: Party, extra: Record<string, unknown> = {}) => ({
  request_id: uuid(), lease_id: p.lease, where: 'my_unit', title: 'Leaking sink', description: 'Water under the sink', category: 'plumbing', urgency: 'urgent', ...extra,
})
const open = async (p: Party) => (await portal(p, '', ask(p), 201)).data.id as string
const detail = async (id: string) => (await admin(`/${id}`)).data
const update = async (id: string, change: Record<string, unknown>, want = 200) => admin(`/${id}/update`, { version: (await detail(id)).work_order.version, ...change }, want)
/** Opened by tenant A, done, tenant pays, with one cost of $123.45. */
async function finished(): Promise<string> {
  const id = await open(A)
  await admin(`/${id}/costs`, { request_id: uuid(), cost_date: ledgerToday(), amount: '123.45', description: 'Repair' }, 201)
  await update(id, { status: 'assigned', vendor_id: vendor, payer: 'tenant' })
  await update(id, { status: 'done' })
  return id
}
const chargeBody = (extra: Record<string, unknown> = {}) => ({ attempt: 1, lease_id: A.lease, amount: '123.45', due_date: ledgerToday(), description: 'Sink repair', ...extra })
const balance = async (lease: string) => Number((await sb.client.from('ar_ledger').select('balance').eq('lease_id', lease).single()).data!.balance)

describe('tenant isolation', () => {
  it('refuses a caller with no sign-in, and one with no tenant record', async () => {
    await portal(null, '', undefined, 401)
    await portal({ ...A, user: { id: uuid(), email: 'stranger@example.com' } }, '', undefined, 500)
  })

  it('tenant B cannot list, read, note, cancel or photograph tenant A\'s request', async () => {
    const id = await open(A)
    expect((await portal(A, '')).data).toHaveLength(1)
    expect((await portal(B, '')).data).toEqual([])
    await portal(B, `/${id}`, undefined, 404)
    await portal(B, `/${id}/notes`, { note: 'hello', photos: [{ file_name: 'x.jpg', content_type: 'image/jpeg', size_bytes: 5 }] }, 404)
    await portal(B, `/${id}/cancel`, {}, 404)
    const d = await detail(id)
    expect(d.work_order.status).toBe('new'); expect(d.events).toHaveLength(1); expect(d.photos).toEqual([])
  })

  it('tenant B cannot open a request on tenant A\'s lease or reuse its form id', async () => {
    await portal(B, '', ask(A), 404)
    const body = ask(A)
    const first = await portal(A, '', body, 201)
    expect((await portal(A, '', body, 201)).data.id).toBe(first.data.id)
    const stolen = await portal(B, '', { ...body, lease_id: B.lease }, 409)
    expect(JSON.stringify(stolen)).not.toContain(first.data.id)
    expect((await portal(B, '/places')).data.map((l: Json) => l.id)).toEqual([B.lease])
  })

  it('tenant A sees status, visit and shared notes, and nothing internal', async () => {
    const id = await open(A)
    await admin(`/${id}/notes`, { note: 'SECRET-NOTE' }, 201)
    await admin(`/${id}/notes`, { note: 'Please clear the counter', visible_to_tenant: true, photos: [{ file_name: 'SECRET-PHOTO.jpg', content_type: 'image/jpeg', size_bytes: 9 }] }, 201)
    await update(id, { status: 'assigned', vendor_id: vendor, estimate: '777.77', payer: 'tenant', payer_reason: 'SECRET-REASON', note: 'SECRET-MOVE' })
    await admin(`/${id}/approve`, { version: (await detail(id)).work_order.version, amount_cents: 77777 })
    await admin(`/${id}/costs`, { request_id: uuid(), cost_date: ledgerToday(), amount: '444.44', description: 'SECRET-COST' }, 201)
    await update(id, { status: 'scheduled', scheduled_start: `${day(3)}T15:00:00Z` })
    const list = await portal(A, ''); const one = await portal(A, `/${id}`)
    const raw = JSON.stringify([list, one])
    expect(raw).not.toContain(vendor)
    // Random ids and times can hold the digits of a hidden amount, so take them out before looking for the amounts.
    const seen = raw.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, 'ID').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-][\d:]+)?/g, 'TIME')
    for (const hidden of ['SECRET', '777', '444', 'Sample Plumbing', 'admin@example.com', 'payer', 'cost', 'estimate', 'approved', 'version', 'tenant_id']) expect(seen, hidden).not.toContain(hidden)
    expect(one.data.request).toMatchObject({ status: 'scheduled', can_cancel: false })
    expect(one.data.request.scheduled_start).toBeTruthy()
    expect(one.data.updates.map((u: Json) => u.note ?? u.status)).toEqual(['scheduled', 'assigned', 'Please clear the counter', 'new'])
  })

  it('an administrator\'s own work order stays hidden until it is shared', async () => {
    const { data } = await admin('', { request_id: uuid(), property_id: A.property, unit_id: A.unit, lease_id: A.lease, title: 'Inspection', description: 'Look around', category: 'other', urgency: 'low' }, 201)
    expect((await portal(A, '')).data).toEqual([])
    await portal(A, `/${data.id}`, undefined, 404)
    await portal(A, `/${data.id}/notes`, { note: 'hi' }, 404)
    await update(data.id, { share_with_tenant: true })
    expect((await portal(A, '')).data).toHaveLength(1)
    expect((await portal(B, '')).data).toEqual([])
  })

  it('a tenant cancels only before work is assigned, and cannot send extra fields', async () => {
    const one = await open(A); const two = await open(A)
    await portal(A, `/${one}/cancel`, { note: 'Fixed itself' })
    expect((await detail(one)).work_order.status).toBe('cancelled')
    await update(two, { status: 'assigned', vendor_id: vendor })
    await portal(A, `/${two}/cancel`, {}, 422)
    await portal(A, '', { ...ask(A), tenant_id: B.tenant }, 422)
  })

  it('the admin API refuses a tenant\'s sign-in', async () => {
    expect((await sb.request('/api/work-orders', { admin: A.user })).status).toBe(403)
    expect((await sb.request('/api/work-orders', { admin: null })).status).toBe(401)
  })
})

describe('running a work order', () => {
  it('warns about vendor papers, and records the choice to go ahead', async () => {
    const id = await open(A)
    const refused = await update(id, { status: 'assigned', vendor_id: badVendor }, 409)
    expect(refused.code).toBe('vendor_paperwork'); expect(refused.warnings).toHaveLength(2)
    expect((await detail(id)).work_order.status).toBe('new')
    await update(id, { status: 'assigned', vendor_id: badVendor, acknowledge_warnings: true })
    const d = await detail(id)
    expect(d.work_order.vendor_warnings).toHaveLength(2)
    expect(d.events.find((e: Json) => e.kind === 'assigned')).toMatchObject({ actor: 'admin@example.com', details: { insurance_expires_on: day(-1), w9_received_on: null } })
  })

  it('answers a stale page and a missing approval at once, in plain words', async () => {
    const id = await open(A)
    await update(id, { status: 'assigned', vendor_id: vendor, estimate: '500.01' })
    expect((await admin(`/${id}/update`, { version: 1, status: 'triaged' }, 409)).error).toMatch(/reload and try again/)
    expect((await update(id, { status: 'in_progress' }, 422)).error).toBe('approve $500.01 first; it is above your limit of $500.00')
    await admin(`/${id}/approve`, { version: (await detail(id)).work_order.version, amount_cents: 50000 }, 422)
    await admin(`/${id}/approve`, { version: (await detail(id)).work_order.version, amount_cents: 50001 })
    await update(id, { status: 'in_progress' })
    expect((await detail(id)).work_order).toMatchObject({ approved_by: 'admin@example.com', approval_needed_cents: null })
  })

  it('lists overdue work', async () => {
    await open(A)
    await sb.pg.exec(`SET session_replication_role = replica; UPDATE work_orders SET respond_by = now() - interval '1 hour'; SET session_replication_role = DEFAULT;`)
    expect((await admin('')).data[0]).toMatchObject({ response_overdue: true, completion_overdue: false })
    expect((await admin('/options')).data.vendors).toHaveLength(2)
  })

  it('suggests who pays from the lease clause', async () => {
    await row('lease_provisions', { lease_id: A.lease, category: 'maintenance_split', summary: 'Tenant repairs plumbing in the premises.', source: 'manual' })
    expect((await detail(await open(A))).payer_suggestion.suggestion).toBe('tenant')
    expect((await detail(await open(B))).payer_suggestion.suggestion).toBe('ask')
  })
})

describe('charging the tenant', () => {
  it('creates one charge for the exact cents however often it is sent, and it reaches the tenant\'s balance', async () => {
    const id = await finished()
    const sent = await Promise.all([1, 2, 3].map(() => admin(`/${id}/charge`, chargeBody(), 201)))
    expect(new Set(sent.map((s) => s.data.charge_id)).size).toBe(1)
    const { data } = await sb.client.from('charges').select('*')
    expect(data).toHaveLength(1)
    expect(data![0]).toMatchObject({ lease_id: A.lease, type: 'other', amount: 123.45, source: 'manual', idempotency_key: `work_order:${id}:1`, period_start: ledgerToday() })
    expect(await balance(A.lease)).toBe(123.45); expect(await balance(B.lease)).toBe(0)
    await admin(`/${id}/charge`, chargeBody({ attempt: 2 }), 409)
  })

  it('voids and charges again; a late copy of the first request does nothing', async () => {
    const id = await finished()
    const { data } = await admin(`/${id}/charge`, chargeBody(), 201)
    await admin(`/${id}/charge/${data.charge_id}/void`, { reason: 'Agreed to split' })
    expect(await balance(A.lease)).toBe(0)
    await admin(`/${id}/charge`, chargeBody(), 409)
    await admin(`/${id}/charge`, chargeBody({ attempt: 2, amount: '60.00' }), 201)
    expect(await balance(A.lease)).toBe(60)
    expect((await detail(id)).next_charge_attempt).toBe(3)
  })

  it('refuses another tenant\'s lease, an unexplained markup, and work the tenant does not pay for', async () => {
    const id = await finished()
    await admin(`/${id}/charge`, chargeBody({ lease_id: B.lease }), 422)
    expect((await admin(`/${id}/charge`, chargeBody({ amount: '123.46' }), 422)).error).toMatch(/more than the recorded cost/)
    await update(id, { payer: 'landlord' })
    expect((await admin(`/${id}/charge`, chargeBody(), 422)).error).toMatch(/tenant pays/)
    expect((await sb.client.from('charges').select('id')).data).toEqual([])
  })

  it('a hand-entered charge holding the key blocks the chargeback instead of doubling it', async () => {
    const id = await finished()
    await row('charges', { lease_id: A.lease, charge_date: ledgerToday(), due_date: ledgerToday(), period_start: ledgerToday(), period_end: ledgerToday(), type: 'other', amount: 1, source: 'manual', idempotency_key: `work_order:${id}:1` })
    await admin(`/${id}/charge`, chargeBody(), 409)
    expect(await balance(A.lease)).toBe(1)
  })

  it('keeps the cost total equal to a plain sum through random adds and voids', async () => {
    const id = await open(A)
    let seed = 7; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    const live = new Map<string, number>()
    for (let i = 0; i < 40; i++) {
      if (live.size && rnd(3) === 0) {
        const cost = [...live.keys()][rnd(live.size)]
        await admin(`/${id}/costs/${cost}/void`, { reason: 'Test' }); live.delete(cost)
      } else {
        const cents = 1 + rnd(999_999)
        const { data } = await admin(`/${id}/costs`, { request_id: uuid(), cost_date: ledgerToday(), amount: (cents / 100).toFixed(2), description: 'Part' }, 201)
        live.set(data.id, cents)
      }
    }
    const { data } = await sb.client.from('work_orders').select('cost_cents').eq('id', id).single()
    expect(data!.cost_cents).toBe([...live.values()].reduce((s, c) => s + c, 0))
  })
})

describe('planned maintenance', () => {
  const schedule = (extra: Record<string, unknown> = {}) => ({ request_id: uuid(), property_id: A.property, title: 'Filter change', description: 'All units', category: 'hvac', every_n: 1, every_unit: 'month', first_due_on: day(5), vendor_id: vendor, ...extra })
  it('previews, creates each occurrence once, and refuses a changed plan', async () => {
    await admin('/schedules', schedule(), 201)
    const plan = (await admin('/schedules/run', {})).data
    expect(plan.rows).toEqual([expect.objectContaining({ due_on: day(5), title: 'Filter change' })])
    expect((await admin('')).data).toEqual([])
    await admin('/schedules', schedule({ title: 'Roof check', category: 'roof', vendor_id: null }), 201)
    await admin('/schedules/run', { apply: true, expected_plan_hash: plan.plan_hash }, 409)
    const next = (await admin('/schedules/run', {})).data
    expect((await admin('/schedules/run', { apply: true, expected_plan_hash: next.plan_hash })).data.created).toBe(2)
    expect((await admin('/schedules/run', {})).data.rows).toEqual([])
    expect((await admin('')).data.map((w: Json) => w.status).sort()).toEqual(['assigned', 'new'])
  })
  it('does not create dates already past, and a paused schedule creates nothing', async () => {
    const { data } = await admin('/schedules', schedule({ first_due_on: day(-400), every_n: 1, every_unit: 'year', lead_days: 0 }), 201)
    expect((await admin('/schedules/run', {})).data.rows).toEqual([])
    const s = (await admin('/schedules')).data[0]
    expect(s.next_due_on > ledgerToday()).toBe(true)
    await admin('/schedules', schedule({ first_due_on: day(0) }), 201)
    const live = (await admin('/schedules')).data.find((x: Json) => x.id !== data.id)
    await admin(`/schedules/${live.id}`, { title: live.title, description: live.description, category: live.category, is_active: false }, 200, 'PUT')
    expect((await admin('/schedules/run', {})).data.rows).toEqual([])
  })
})

describe('the TypeScript mirrors match the database', () => {
  it('status moves', async () => {
    const { rows } = await sb.pg.query<{ a: string; b: string; ok: boolean }>(
      'SELECT a, b, wo_can_move(a, b) AS ok FROM unnest($1::text[]) a CROSS JOIN unnest($1::text[]) b', [[...STATUSES]])
    expect(rows).toHaveLength(64)
    for (const r of rows) expect(TRANSITIONS[r.a as keyof typeof TRANSITIONS].includes(r.b as never), `${r.a} to ${r.b}`).toBe(r.ok)
  })
  it('schedule dates', async () => {
    for (const c of [['2024-02-29', 1, 'year'], ['2025-01-31', 1, 'month'], ['2025-08-30', 6, 'month'], ['2025-12-31', 2, 'week']] as const) {
      const cad: Cadence = { first_due_on: c[0], every_n: c[1], every_unit: c[2] }
      const { rows } = await sb.pg.query<{ d: string }>('SELECT wo_occurrence($1::date, $2, $3, k)::text AS d FROM generate_series(0, 30) k ORDER BY k', [...c])
      expect(rows.map((r) => r.d)).toEqual(rows.map((_, k) => occurrence(cad, k)))
    }
  })
})
