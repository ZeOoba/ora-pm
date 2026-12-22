// The seams between work orders and the rest of the app, over the real schema: the tenant mount, the daily
// maintenance run, and what the charges page says about a charge that came from a work order.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ledgerToday } from '../../server/lib/gl'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
const P = '51000000-0000-4000-8000-000000000001'
const U = '52000000-0000-4000-8000-000000000001'
const T = '53000000-0000-4000-8000-000000000001'
const L = '54000000-0000-4000-8000-000000000001'

beforeAll(async () => {
  sb = await startPgliteSupabase()
  await sb.pg.exec(`
    INSERT INTO properties (id, name, address, city, state, zip) VALUES ('${P}', 'Sample Park', '1 Sample Way', 'Columbus', 'OH', '43215');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('${U}', '${P}', '100', 5000);
    INSERT INTO tenants (id, name) VALUES ('${T}', 'Sample Tenant');
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly) VALUES ('${L}', '${T}', '${U}', '2026-01-01', '2030-12-31', 5000);
  `)
}, 120_000)
afterAll(() => sb.stop())

const cron = (secret?: string) => sb.request('/api/cron/maintenance-schedules', {
  method: 'POST', admin: null, headers: secret ? { Authorization: `Bearer ${secret}` } : {},
})

describe('work order wiring', () => {
  it('serves the tenant routes only to a signed-in tenant', async () => {
    expect((await sb.request('/api/portal/requests', { admin: null })).status).toBe(401)
  })

  it('creates due maintenance once, however often the daily run fires, and needs the cron secret', async () => {
    expect((await cron()).status).toBe(401)
    const made = await sb.request('/api/work-orders/schedules', { body: {
      property_id: P, title: 'Replace filters', description: 'Rooftop units', category: 'hvac', urgency: 'routine',
      request_id: '55000000-0000-4000-8000-000000000001', every_n: 3, every_unit: 'month', first_due_on: ledgerToday(), } })
    expect(made.status, await made.clone().text()).toBe(201)
    const first = await cron('local-cron-secret')
    expect(await first.json()).toEqual({ created: 1 })
    expect(await (await cron('local-cron-secret')).json()).toEqual({ created: 0 })
  })

  it('refuses a hand-made charge that uses a work order reference', async () => {
    const res = await sb.request('/api/charges', { body: {
      lease_id: L, charge_date: '2026-03-01', due_date: '2026-03-31', period_start: '2026-03-01', period_end: '2026-03-01',
      type: 'other', amount: 10, idempotency_key: 'work_order:x:1' } })
    expect(res.status).toBe(422)
    expect(((await res.json()) as { error: string }).error).toContain('work order')
  })
})
