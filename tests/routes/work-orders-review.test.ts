/// <reference types="node" />
// Faults an independent review found in work orders, each reproduced through the API on the real schema.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { localToken } from '../../demo/adapter/supabase'
import { ledgerToday } from '../../server/lib/gl'

let sb: PgliteSupabase
const uuid = () => crypto.randomUUID()
const day = (n: number) => new Date(Date.parse(`${ledgerToday()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
let user: { id: string; email: string }
let [property, unit, tenant, lease] = ['', '', '', '']

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are asserted field by field
type Json = any
async function admin(path: string, body?: unknown, want = 200, method?: string): Promise<Json> {
  const res = await sb.request(`/api/work-orders${path}`, { body, method })
  const json = await res.json()
  expect(res.status, JSON.stringify(json)).toBe(want)
  return json
}
async function portal(path: string, body?: unknown, want = 200): Promise<Json> {
  const res = await sb.request(`/api/portal/requests${path}`, { body, admin: null, headers: { Authorization: `Bearer ${localToken(user)}` } })
  const json = await res.json()
  expect(res.status, JSON.stringify(json)).toBe(want)
  return json
}
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => {
  await sb.reset()
  ;[property, unit, tenant, lease] = [uuid(), uuid(), uuid(), uuid()]
  user = { id: uuid(), email: 'tenant@example.com' }
  await sb.pg.exec(`
    INSERT INTO auth.users (id, email) VALUES ('${user.id}', '${user.email}');
    INSERT INTO properties (id, name, address, city, state) VALUES ('${property}', 'Sample Park', '1 Sample Way', 'Sampleton', 'OH');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('${unit}', '${property}', '100', 5000);
    INSERT INTO tenants (id, name, auth_user_id) VALUES ('${tenant}', 'Sample Tenant', '${user.id}');
    INSERT INTO leases (id, tenant_id, unit_id, status, start_date, end_date, base_rent_monthly) VALUES ('${lease}', '${tenant}', '${unit}', 'active', '2020-01-01', '2035-12-31', 1000);
    UPDATE work_order_settings SET approval_limit_cents = 50000;`)
})
const ask = (extra: Record<string, unknown> = {}) => ({
  request_id: uuid(), lease_id: lease, where: 'my_unit', title: 'Leaking sink', description: 'Water under the sink', category: 'plumbing', urgency: 'low', ...extra })
const open = async () => (await portal('', ask(), 201)).data.id as string
const wo = async (id: string) => (await admin(`/${id}`)).data.work_order
const update = async (id: string, change: Record<string, unknown>, want = 200) => admin(`/${id}/update`, { version: (await wo(id)).version, ...change }, want)
const cost = (extra: Record<string, unknown> = {}) => ({ request_id: uuid(), cost_date: ledgerToday(), amount: '100.00', description: 'Repair', ...extra })

describe('a form sent again after it was changed', () => {
  it('does not tell a tenant an emergency was sent when the low-urgency copy was kept', async () => {
    const first = ask()
    const { data } = await portal('', first, 201)
    expect((await portal('', { ...first, urgency: 'emergency' }, 409)).error).toMatch(/already sent/)
    await portal('', { ...first, access_notes: 'Ring twice' }, 409)
    await update(data.id, { urgency: 'urgent' })
    expect((await portal('', first, 201)).data.id).toBe(data.id) // an exact copy is still the same request
  })
  it('does not accept a different cost or schedule as a copy of the first', async () => {
    const id = await open(); const c = cost()
    await admin(`/${id}/costs`, c, 201); await admin(`/${id}/costs`, c, 201)
    await admin(`/${id}/costs`, { ...c, invoice_number: 'A-2' }, 409)
    await admin(`/${id}/costs`, { ...c, description: 'Second visit' }, 409)
    const s = { request_id: uuid(), property_id: property, title: 'Filters', description: 'All units', category: 'hvac', every_n: 1, every_unit: 'year', first_due_on: day(5) }
    const { data } = await admin('/schedules', s, 201)
    expect((await admin('/schedules', s)).data.id).toBe(data.id)
    await admin('/schedules', { ...s, every_unit: 'month' }, 409)
    await admin('/schedules', { ...s, description: 'Unit 1 only' }, 409)
  })
})

describe('what a tenant sees', () => {
  it('not the administrator\'s own access notes on a work order shared with them', async () => {
    const { data } = await admin('', { request_id: uuid(), property_id: property, unit_id: unit, lease_id: lease, title: 'Inspection', description: 'Yearly look', access_notes: 'LOCKBOX-CODE', category: 'other', urgency: 'low', share_with_tenant: true }, 201)
    expect(JSON.stringify([await portal(''), await portal(`/${data.id}`)])).not.toContain('LOCKBOX-CODE')
  })
  it('a tenant cannot cancel work the administrator opened', async () => {
    const { data } = await admin('', { request_id: uuid(), property_id: property, unit_id: unit, lease_id: lease, title: 'Inspection', description: 'Yearly look', category: 'life_safety', urgency: 'low', share_with_tenant: true }, 201)
    expect((await portal('')).data[0].can_cancel).toBe(false)
    await portal(`/${data.id}/cancel`, {}, 422)
    expect((await wo(data.id)).status).toBe('new')
  })
  it('a second tap on cancel is not an error', async () => {
    const id = await open()
    await portal(`/${id}/cancel`, {}); await portal(`/${id}/cancel`, {})
    expect((await admin(`/${id}`)).data.events.filter((e: Json) => e.to_status === 'cancelled')).toHaveLength(1)
  })
  it('a note on a closed or cancelled request is refused, not filed where nobody looks', async () => {
    const id = await open()
    await portal(`/${id}/cancel`, {})
    expect((await portal(`/${id}/notes`, { note: 'It leaks again' }, 422)).error).toMatch(/new request/)
    const other = await open()
    await update(other, { status: 'assigned', assignee: 'Our crew' }); await update(other, { status: 'done' })
    await portal(`/${other}/notes`, { note: 'Still drips' }, 201)
    await update(other, { status: 'closed' })
    await portal(`/${other}/notes`, { note: 'Still drips' }, 422)
  })
})

describe('the approval limit', () => {
  it('cannot be passed by cancelling, or by adding the cost once the work is closed or cancelled', async () => {
    const id = await open()
    await update(id, { status: 'assigned', assignee: 'Our crew' }); await update(id, { status: 'in_progress' })
    await admin(`/${id}/costs`, cost({ amount: '9000.00' }), 201)
    expect((await update(id, { status: 'cancelled', note: 'Stopped' }, 422)).error).toMatch(/approve \$9,000\.00 first/)
    const closed = await open()
    await update(closed, { status: 'assigned', assignee: 'Our crew' }); await update(closed, { status: 'done' }); await update(closed, { status: 'closed' })
    await admin(`/${closed}/costs`, cost({ amount: '400.00' }), 201)
    expect((await admin(`/${closed}/costs`, cost({ amount: '100.01' }), 422)).error).toMatch(/reopen/)
    expect((await wo(closed)).cost_cents).toBe(40_000)
    const dropped = await open()
    await portal(`/${dropped}/cancel`, {})
    await admin(`/${dropped}/costs`, cost({ amount: '500.01' }), 422)
  })
  it('an estimate alone does not stop a cancellation, and a tenant never sees the figures', async () => {
    const id = await open()
    await update(id, { estimate: '9000.00' })
    await portal(`/${id}/cancel`, {})
    const spent = await open()
    await admin(`/${spent}/costs`, cost({ amount: '9000.00' }), 201)
    expect((await portal(`/${spent}/cancel`, {}, 422)).error).not.toMatch(/\$|limit/)
  })
})

describe('dates', () => {
  it('a schedule that ended is not back-filled when its last date is moved out', async () => {
    const s = { title: 'Mowing', description: 'Front lawn', category: 'parking_grounds', vendor_id: null }
    const { data } = await admin('/schedules', { ...s, request_id: uuid(), property_id: property, every_n: 1, every_unit: 'week', first_due_on: day(-350), ends_on: day(-200) }, 201)
    await sb.pg.exec(`SET session_replication_role = replica; UPDATE work_order_schedules SET active_from = '${day(-350)}'; SET session_replication_role = DEFAULT;`)
    await sb.pg.query('SELECT wo_run_schedules(gl_today(), NULL, $1)', ['daily run'])
    await admin(`/schedules/${data.id}`, { ...s, lead_days: 0, ends_on: null, is_active: true }, 200, 'PUT')
    expect((await admin('/schedules/run', {})).data.rows.map((r: Json) => r.due_on)).toEqual([ledgerToday()])
  })
  it('one unit moved to another property does not stop every other schedule', async () => {
    const other = uuid()
    await sb.pg.exec(`INSERT INTO properties (id, name, address, city, state) VALUES ('${other}', 'Sample Yard', '2 Sample Way', 'Sampleton', 'OH')`)
    for (const unit_id of [unit, null]) await admin('/schedules', { request_id: uuid(), property_id: property, unit_id, title: 'Filters', description: 'All', category: 'hvac', every_n: 1, every_unit: 'year', first_due_on: day(0) }, 201)
    await sb.pg.exec(`UPDATE units SET property_id = '${other}' WHERE id = '${unit}'`)
    const res = await sb.request('/api/cron/maintenance-schedules', { method: 'POST', admin: null, headers: { Authorization: 'Bearer local-cron-secret' } })
    expect(await res.json()).toEqual({ created: 2 })
    expect((await admin('')).data.find((w: Json) => w.unit_id === unit).property_id).toBe(other)
  })
  it('raising the urgency later does not make an answer that was on time late', async () => {
    const id = await open()
    await sb.pg.exec(`SET session_replication_role = replica; UPDATE work_orders SET created_at = now() - interval '3 days', respond_by = now() + interval '2 days'; SET session_replication_role = DEFAULT;`)
    await update(id, { status: 'triaged' })
    await update(id, { urgency: 'emergency' })
    expect((await wo(id)).responded_late).toBe(false)
  })
})

describe('the tenant charge', () => {
  it('cannot be edited in the database, due date and wording included', async () => {
    const id = await open()
    await update(id, { status: 'assigned', assignee: 'Our crew', payer: 'tenant' }); await update(id, { status: 'done' })
    const { data } = await admin(`/${id}/charge`, { attempt: 1, lease_id: lease, amount: '10.00', due_date: day(10), description: 'Sink', over_cost_reason: 'Agreed' }, 201)
    for (const change of [{ due_date: day(-60) }, { description: 'Rent' }, { period_start: '2020-01-01' }, { source: 'auto' }]) {
      const { error } = await sb.client.from('charges').update(change).eq('id', data.charge_id)
      expect(error?.message, JSON.stringify(change)).toMatch(/came from a work order/)
    }
    await admin(`/${id}/charge/${data.charge_id}/void`, { reason: 'Agreed' })
  })
})

describe('request flooding', () => {
  it('stops at 30 messages an hour, refused ones included, and says to call', async () => {
    const id = await open()
    for (let i = 0; i < 29; i++) await portal(`/${id}/notes`, i % 2 ? {} : { note: `n${i}` }, i % 2 ? 422 : 201)
    expect((await portal('', ask(), 429)).error).toMatch(/please call/)
    await portal(`/${id}`)
  })
})
