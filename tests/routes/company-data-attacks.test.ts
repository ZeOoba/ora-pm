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

describe('no month before the next one is ever billed because of a load', () => {
  it.each([['this month', '2026-12-31'], ['last month', '2026-11-30'], ['last month, on its first day', '2026-11-01'], ['some months ago', '2026-08-15']])('a new lease that ended %s', async (_, end) => {
    await place()
    const p = await preview(files({ end }))
    expect(find(p, 'lease')).toMatchObject({ status: 'new', loads: true, bill: { before: 0, after: 0, this_month: null } })
    await load(files({ end }))
    for (const m of ['2026-12', '2026-11', '2026-10', '2026-08', '2026-07']) expect([m, await billed(m)]).toEqual([m, 0])
    expect((await preview(files({ end }))).writes).toBe(0)
  })
  it('a lease that ends this month is not called past its end', async () => {
    await place()
    expect(find(await preview(files({ end: '2026-12-31' })), 'lease').notes.join(' ')).toMatch(/nothing is billed/)
    expect(find(await preview(files({ end: '2026-12-31' })), 'lease').notes.join(' ')).not.toMatch(/Past its end/)
  })
  it('an earlier start taken from the papers', async () => {
    await app('2026-12-15', '2028-12-31')
    const was = [await billed('2026-12'), await billed('2026-11')]
    const f = files({})
    const d = yes(find(await preview(f), 'lease'), 'start_date')
    const due = find(await preview(f, d), 'lease').bill!
    expect(due).toMatchObject({ before: 110000, after: 110000 })
    await load(f, d)
    expect(was[1]).toBe(0)
    // The days before the start the app had are never added; at worst the month is left for a person.
    expect(await billed('2026-12')).toBeLessThanOrEqual(was[0])
    expect(await billed('2026-11')).toBe(0)
    on('2027-01-01')
    expect(await billed('2027-01')).toBe(110000)
    expect((await preview(f)).writes).toBe(0)
  })
  it('a longer end when the app’s rent schedule already ran past the old one', async () => {
    await app('2025-01-01', '2026-10-15', `INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source) VALUES ('${L}', '2025-01-01', '2029-12-31', 1000, 'manual')`)
    const was = await Promise.all(['2026-12', '2026-11', '2026-10', '2026-09'].map(billed))
    const f = files({})
    const d = yes(find(await preview(f), 'lease'), 'end_date')
    expect(find(await preview(f, d), 'lease').bill).toMatchObject({ before: 0, after: 110000, this_month: null })
    await load(f, d)
    expect([await billed('2026-12'), await billed('2026-11'), await billed('2026-09')]).toEqual([was[0], was[1], was[3]])
    expect(await billed('2026-10')).toBeLessThanOrEqual(was[2])
    on('2027-01-01')
    expect(await billed('2027-01')).toBe(110000)
    expect((await preview(f)).writes).toBe(0)
  })
})

describe('the calendar', () => {
  it.each([['the evening of the 31st in Chicago, already January in UTC', '2027-01-01', '04:30:00Z', '2027-01'], ['midnight in Chicago, 1 am in New York', '2027-01-01', '06:00:00Z', '2027-02'], ['a leap day’s month', '2028-01-31', '16:00:00Z', '2028-02'], ['the 1st', '2026-12-01', '16:00:00Z', '2027-01']])('%s', async (_, day, time, next) => {
    await place()
    on(day, time)
    const p = await preview(files({ start: '2025-01-01', end: '2029-12-31' }))
    expect(p.next_bill_month).toBe(next)
    await load(files({ start: '2025-01-01', end: '2029-12-31' }))
    expect(await rows('SELECT min(effective_start)::text s FROM lease_rent_schedule')).toEqual([{ s: `${next}-01` }])
  })
  it('a preview from the last day of a month cannot be loaded on the first', async () => {
    await place()
    on('2027-01-01', '04:59:00Z')
    const p = await preview(files({}))
    on('2027-01-01', '05:01:00Z')
    expect((await post('load', { files: upload(files({})), plan_hash: p.plan_hash })).status).toBe(409)
    expect(await rows('SELECT count(*)::int n FROM leases')).toEqual([{ n: 0 }])
  })
  it('a rent step dated today changes the next bill, not this one', async () => {
    await app('2025-01-01', '2028-12-31')
    const f = files({ base_rent_monthly: '' })
    f.rent_steps = [{ lease_key: 'a', from: '2025-01-01', to: '2026-12-21', base_rent_monthly: '1000' }, { lease_key: 'a', from: '2026-12-22', to: '', base_rent_monthly: '1200' }]
    await load(f, yes(find(await preview(f), 'lease'), 'rent'))
    expect(await billed('2026-12')).toBe(110000)
    on('2027-01-01')
    expect(await billed('2027-01')).toBe(130000)
  })
})

describe('month to month', () => {
  const f = files({ end: '', status: 'month_to_month' })
  it('is loaded only when a person agrees to the day it bills to, and only once', async () => {
    await place()
    const p = await preview(f)
    expect(find(p, 'lease')).toMatchObject({ status: 'new', ask: true, loads: false, problems: [expect.stringMatching(/Month to month.*Dec 31, 2027/)] })
    expect(await rows('SELECT count(*)::int n FROM leases')).toEqual([{ n: 0 }])
    const d: Decisions = { [find(p, 'lease').key]: { load: true } }
    expect(find(await preview(f, d), 'lease').bill).toMatchObject({ before: 0, after: 110000 })
    await load(f, d)
    expect(await rows('SELECT end_date::text e, notes FROM leases')).toEqual([{ e: '2027-12-31', notes: 'Company data: month to month' }])
    for (const m of ['2026-12', '2026-11']) expect(await billed(m)).toBe(0)
    // Next month the same file is still the same lease.
    on('2027-01-05')
    expect((await preview(f)).writes).toBe(0)
    expect(find(await preview(f), 'lease').status).toBe('same')
    expect(await billed('2027-01')).toBe(110000)
  })
  it('a blank end with no such word is still refused', async () => {
    await place()
    expect(find(await preview(files({ end: '' })), 'lease')).toMatchObject({ status: 'refused', problems: [expect.stringMatching(/no end date/)] })
  })
})

describe('who is who', () => {
  it('a name that could be two tenants in the files is not given to the first', async () => {
    await place()
    const f = files({ tenant: 'Maple' })
    f.tenants = [{ tenant: 'Maple LLC' }, { tenant: 'Maple Inc' }]
    const p = await preview(f, Object.fromEntries((await preview(f)).records.filter((r) => r.kind === 'tenant').map((r) => [r.key, { load: true }])))
    expect(find(p, 'lease', 'Maple')).toMatchObject({ status: 'refused', problems: [expect.stringMatching(/more than one tenant/)] })
  })
  it('a name that could be two companies links the property to neither', async () => {
    const f: Files = { companies: [{ company: 'Maple LLC', basis: 'cash' }, { company: 'Maple Inc', basis: 'cash' }], properties: [{ property: '10 Alder St', address: '10 Alder St', city: 'Testville', state: 'OH', company: 'Maple' }] }
    await load(f)
    expect(await rows('SELECT gl_entity_id FROM properties')).toEqual([{ gl_entity_id: null }])
  })
  it.each(['new', T])('the same name at another property is asked about: one login must not see a stranger’s lease (%s)', async (as) => {
    await app('2025-01-01', '2028-12-31', `INSERT INTO auth.users (id) VALUES ('${uid(9, 1)}'); UPDATE tenants SET auth_user_id = '${uid(9, 1)}'; INSERT INTO properties (id, name, address, city, state, property_type) VALUES ('${uid(2, 2)}', '90 Birchwood Rd', '90 Birchwood Rd', 'Mocksburg', 'IN', 'industrial'); INSERT INTO units (id, property_id, suite, sf, status) VALUES ('${uid(3, 9)}', '${uid(2, 2)}', '7', 500, 'vacant')`)
    const f = files({ property: '90 Birchwood Rd', unit: '7' })
    const t = find(await preview(f), 'tenant')
    expect(t).toMatchObject({ status: 'cannot_match', can_be_new: true, candidates: [{ id: T }], problems: [expect.stringMatching(/another property/)] })
    expect(await preview(f)).toMatchObject({ writes: 0 })
    await load(f, { [t.key]: { as } })
    expect(await rows(`SELECT count(*)::int n FROM tenants`)).toEqual([{ n: as === 'new' ? 2 : 1 }])
    // The answer holds the next time.
    expect(await preview(f)).toMatchObject({ writes: 0, counts: { cannot_match: 0 } })
  })
  it('says so when the tenant being matched has a portal login or pays by autopay', async () => {
    await app('2025-01-01', '2028-12-31', `INSERT INTO auth.users (id) VALUES ('${uid(9, 1)}'); UPDATE tenants SET auth_user_id = '${uid(9, 1)}'; UPDATE leases SET autopay_enabled = true`)
    const f = files({ base_rent_monthly: '1500' }, { tenant: 'Velvet Joinery' })
    const t = find(await preview(f), 'tenant')
    expect(t.status).toBe('cannot_match')
    expect(t.notes.join(' ')).toMatch(/portal/)
    const same: Decisions = { [t.key]: { as: T, fields: { name: 'file' } } }
    const p = await preview(f, same)
    expect(find(p, 'tenant').notes.join(' ')).toMatch(/portal/)
    expect(find(p, 'lease').notes.join(' ')).not.toMatch(/autopay/)
    expect(find(await preview(f, { ...same, ...yes(find(p, 'lease'), 'rent') }), 'lease').notes.join(' ')).toMatch(/autopay/)
  })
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
