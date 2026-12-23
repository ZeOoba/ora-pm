// Attacks on the company data loader, on the real schema: months already past, dates at a year's end, look-alike names,
// logins, numbers and names that must not get in. Every name and number is made up.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { csv, uid, type Files, type Table } from '../fixtures/company-data'
import type { Plan, PlanRecord } from '../../server/lib/company-data/plan'
import type { Decisions } from '../../server/lib/company-data/groups'

type View = Omit<Plan, 'ops' | 'items'> & { plan_hash: string; writes: number }
let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ CONFIDENTIAL_TERMS: 'zzyzx quarry' }) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); on('2026-12-22') })
afterEach(() => { vi.useRealTimers() })

/** `noon` UTC unless a time is given. */
const on = (day: string, time = '16:00:00Z') => vi.useFakeTimers({ now: new Date(`${day}T${time}`), toFake: ['Date'] })
const upload = (f: Files) => Object.entries(f).map(([name, rows]) => ({ name: `${name}.csv`, text: csv(rows) }))
const post = async (path: string, body: object) => { const r = await sb.request(`/api/company-data/${path}`, { body }); return { status: r.status, body: await r.json() as { data: View; error?: string } } }
const preview = async (f: Files, decisions: Decisions = {}) => { const r = await post('preview', { files: upload(f), decisions }); expect(r.body.error).toBeUndefined(); return r.body.data }
const load = async (f: Files, decisions: Decisions = {}) => { const p = await preview(f, decisions); const r = await post('load', { files: upload(f), decisions, plan_hash: p.plan_hash }); expect([r.status, r.body.error]).toEqual([200, undefined]); return r.body.data }
const rows = async <T = Record<string, unknown>>(sql: string) => (await sb.pg.query<T>(sql)).rows
const find = (p: View, kind: string, title = '') => p.records.find((r) => r.kind === kind && r.title.includes(title))!
const yes = (r: PlanRecord, ...fields: string[]): Decisions => ({ [r.key]: { fields: Object.fromEntries(fields.map((f) => [f, 'file' as const])) } })
/** What the real run would post for one month, in cents over every lease. */
let runs = 0
const billed = async (month: string) => {
  // The run allows ten calls an hour, so the calls move between two hours of the same day.
  const day = new Date().toISOString().slice(0, 10)
  vi.setSystemTime(new Date(`${day}T${Math.floor(runs++ / 9) % 2 ? '17' : '15'}:30:00Z`))
  const r = await sb.request(`/api/cron/monthly-billing?year=${month.slice(0, 4)}&month=${Number(month.slice(5))}&dryRun=1&allow_backfill=1`, { method: 'POST', admin: null, headers: { Authorization: `Bearer ${sb.env.CRON_SECRET}` } })
  const b = await r.json() as { leases: { charges: { amount: number }[] }[] }
  if (!b.leases) throw new Error(JSON.stringify(b).slice(0, 400))
  return b.leases.flatMap((l) => l.charges).reduce((n, c) => n + Math.round(c.amount * 100), 0)
}

const [P, U, T, L] = [uid(2, 1), uid(3, 1), uid(4, 1), uid(5, 1)]
const place = () => sb.pg.exec(`INSERT INTO properties (id, name, address, city, state, property_type) VALUES ('${P}', '10 Alder St', '10 Alder St', 'Testville', 'OH', 'industrial');
  INSERT INTO units (id, property_id, suite, sf, status) VALUES ('${U}', '${P}', '1', 1000, 'occupied'), ('${uid(3, 2)}', '${P}', '2', 1000, 'vacant')`)
const app = async (start: string, end: string, extra = '') => {
  await place()
  await sb.pg.exec(`INSERT INTO tenants (id, name) VALUES ('${T}', 'Cobalt Drones');
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, status, rent_type, base_rent_monthly, cam_estimate_monthly) VALUES ('${L}', '${T}', '${U}', '${start}', '${end}', 'active', 'nnn', 1000, 100); ${extra}`)
}
const files = (lease: Record<string, string>, tenant: Record<string, string> = {}): Files => ({
  tenants: [{ tenant: 'Cobalt Drones', ...tenant }],
  leases: [{ lease_key: 'a', property: '10 Alder St', unit: '1', tenant: tenant.tenant ?? 'Cobalt Drones', start: '2025-01-01', end: '2028-12-31', base_rent_monthly: '1000', cam_monthly: '100', status: 'active', ...lease }],
})

describe('what must never get in', () => {
  const refused = async (vendors: Table) => (await preview({ vendors })).refused.length
  it('a short parcel number does not switch the number check off', async () => {
    expect((await preview({ properties: [{ property: '10 Alder St', parcel: '5', quote: 'Tax id 123-45-6789' }, { property: '20 Alder St', parcel: '4', quote: '123-45-6789' }] })).refused).toHaveLength(2)
  })
  it('a confidential name split over two cells stops the load', async () => {
    expect((await preview({ vendors: [{ vendor: 'Zzyzx', trade: 'Quarry' }] })).blocking).toHaveLength(1)
    expect((await preview({ vendors: [{ vendor: 'Example', 'zzyzx quarry': 'x' }] })).blocking).toHaveLength(1)
  })
  it('a number in a file’s folder name stops the load', async () => {
    const r = await post('preview', { files: [{ name: 'SSN 123-45-6789/vendors.csv', text: 'vendor\nExample' }] })
    expect(r.body.data.blocking).toHaveLength(1)
    expect(JSON.stringify(r.body)).not.toContain('6789')
  })
  it('a formula, markup or a path in a name is kept as plain text', async () => {
    expect(await refused([{ vendor: '=1+1' }, { vendor: '<img src=x onerror=1>' }, { vendor: '../../etc' }])).toBe(0)
  })
  it('nobody but an admin reaches the property records or the sources', async () => {
    for (const admin of [null, { id: uid(9, 9), email: 'tenant@example.com' }]) {
      for (const [method, path] of [['GET', `company-data/sources/leases/${L}`], ['GET', `property-records/${P}`], ['PUT', `property-records/${P}/facts`], ['PUT', `property-records/company/${P}`], ['POST', `property-records/${P}/loans`], ['PUT', `property-records/loans/${P}`]]) {
        expect([401, 403]).toContain((await sb.request(`/api/${path}`, { method, admin, ...(method === 'GET' ? {} : { body: {} }) })).status)
      }
    }
  })
})

describe('the database function', () => {
  it('takes every lock at once or none, so it can never hold one that billing needs while waiting for another', async () => {
    // Found on real Postgres with two sessions: the billing run was the one Postgres ended.
    const [{ d }] = await rows<{ d: string }>(`SELECT pg_get_functiondef('apply_company_load(jsonb)'::regprocedure) d`)
    expect(d).toMatch(/IN EXCLUSIVE MODE NOWAIT/)
    // service_role has no right that lets it lock this one before Postgres 17 (0030).
    expect(d).not.toMatch(/LOCK TABLE[^;]*balance_forwards/)
  })
})

describe('critical dates', () => {
  it('a second policy of the same kind that runs beside the first does not hide it', async () => {
    await place()
    const add = (a: string, b: string, carrier: string) => sb.pg.exec(`INSERT INTO property_insurance_policies (property_id, carrier, kind, starts_on, ends_on) VALUES ('${P}', '${carrier}', 'property', CURRENT_DATE + ${a}, CURRENT_DATE + ${b})`)
    await add('-335', '30', 'First')
    await add('-300', '65', 'Beside it')
    const list = async () => (await rows<{ c: string }>(`SELECT tenant_name c FROM critical_dates WHERE date_type = 'policy_expiration' ORDER BY 1`)).map((r) => r.c)
    expect(await list()).toEqual(['Beside it', 'First'])
    await add('30', '395', 'Renewal')
    expect(await list()).toEqual(['Beside it'])
  })
})
