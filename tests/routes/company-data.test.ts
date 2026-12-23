// The company data loader on the real schema: 20 companies, 25 properties, 150 leases against an app that already
// holds 70 of those leases under other spellings.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { IN_APP, iso, LEASES, leaseKey, monthEnd, monthStart, NEXT, paperFiles, PROPERTIES, seedApp, tenantName, TODAY, uid, upload, type Files } from '../fixtures/company-data'
import type { Plan, PlanRecord } from '../../server/lib/company-data/plan'
import type { Decisions } from '../../server/lib/company-data/groups'

type View = Omit<Plan, 'ops' | 'items'> & { plan_hash: string; writes: number; loaded?: { load_id: string; added: number; changed: number } | null }
let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ CONFIDENTIAL_TERMS: 'zzyzx quarry' }) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); await seedApp(sb) })
afterEach(() => { vi.useRealTimers() })

const send = async (path: string, body: object) => { const r = await sb.request(`/api/company-data/${path}`, { body }); return { status: r.status, body: await r.json() as { data: View; error?: string } } }
const preview = async (files: Files, decisions: Decisions = {}) => { const r = await send('preview', { files: upload(files), decisions }); expect(r.body.error).toBeUndefined(); return r.body.data }
const load = async (files: Files, decisions: Decisions = {}) => { const p = await preview(files, decisions); return send('load', { files: upload(files), decisions, plan_hash: p.plan_hash }) }
const rows = async <T = Record<string, unknown>>(sql: string) => (await sb.pg.query<T>(sql)).rows
const find = (p: View, kind: string, title: string) => { const r = p.records.find((x) => x.kind === kind && x.title.includes(title)); if (!r) throw new Error(`no ${kind} ${title}`); return r }
const field = (r: PlanRecord, f: string) => r.fields.find((x) => x.field === f)!
const lease = (p: View, n: number) => find(p, 'lease', tenantName(n))
const TABLES = ['gl_entities', 'company_details', 'properties', 'property_facts', 'units', 'tenants', 'leases', 'lease_rent_schedule', 'lease_recurring_charges', 'lease_provisions', 'lease_amendments', 'lease_critical_dates', 'lease_move_events', 'renewals', 'vendors', 'property_loans', 'property_insurance_policies', 'property_tax_bills', 'property_record_links', 'record_questions', 'company_loads', 'company_load_items',
  'charges', 'payments', 'gl_journal_entries', 'gl_journal_lines', 'deposit_events', 'balance_forwards', 'sent_notifications', 'tenant_notices']
const everything = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await rows(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h, count(*)::int AS n FROM ${t} x`))[0]])))
const money = async () => { const e = await everything(); return Object.fromEntries(['charges', 'payments', 'gl_journal_entries', 'gl_journal_lines', 'deposit_events', 'balance_forwards', 'sent_notifications', 'tenant_notices'].map((t) => [t, e[t]])) }
/** The real run's own dry run for a month, as if on `on`. Lease id -> cents. */
const billingRun = async (month: string, on: string) => {
  vi.useFakeTimers({ now: new Date(`${on}T16:00:00Z`), toFake: ['Date'] })
  const r = await sb.request(`/api/cron/monthly-billing?year=${month.slice(0, 4)}&month=${Number(month.slice(5, 7))}&dryRun=1`, { method: 'POST', admin: null, headers: { Authorization: `Bearer ${sb.env.CRON_SECRET}`, 'x-cron-secret': sb.env.CRON_SECRET } })
  vi.useRealTimers()
  const b = await r.json() as { leases: { lease_id: string; charges: { amount: number; frozen_by_balance_forward: boolean }[] }[]; error?: string }
  expect(b.error).toBeUndefined()
  return new Map(b.leases.map((l) => [l.lease_id, l.charges.filter((c) => !c.frozen_by_balance_forward).reduce((n, c) => n + Math.round(c.amount * 100), 0)]))
}
const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0)

describe('the whole company', () => {
  it('matches what is there, adds what is not, and a second load changes nothing', async () => {
    const files = paperFiles()
    const before = await money()
    const run0 = await billingRun(NEXT, NEXT)
    const p = await preview(files)
    expect(p.blocking).toEqual([])
    expect(p.counts).toMatchObject({ cannot_match: 0, refused: 0 })
    expect(p.records.filter((r) => r.kind === 'lease' && r.status === 'new')).toHaveLength(150 - IN_APP.length)
    expect(p.records.filter((r) => r.kind === 'property' && r.status === 'new')).toHaveLength(11)
    // Nothing the app holds is touched unless someone says so.
    expect(p.records.filter((r) => r.status === 'different' && r.loads)).toEqual([])
    // Every lease the app has bills what it billed.
    for (const l of IN_APP) { const b = lease(p, l.n).bill!; expect([l.n, b.before]).toEqual([l.n, b.after]) }

    const t = Date.now()
    const done = await send('load', { files: upload(files), plan_hash: p.plan_hash })
    expect([done.status, done.body.error]).toEqual([200, undefined])
    expect(Date.now() - t).toBeLessThan(25_000)
    expect(await rows(`SELECT (SELECT count(*)::int FROM gl_entities) c, (SELECT count(*)::int FROM properties) p, (SELECT count(*)::int FROM units) u, (SELECT count(*)::int FROM tenants) t, (SELECT count(*)::int FROM leases) l, (SELECT count(*)::int FROM vendors) v`))
      .toEqual([{ c: 20, p: 25, u: 150, t: 150, l: 150, v: 1 }])
    // Not a cent posted, not a notice sent.
    expect(await money()).toEqual(before)

    // The next real run bills exactly what the preview said, lease by lease.
    const run1 = await billingRun(NEXT, NEXT)
    expect(total(run0)).toBe(p.totals.before)
    expect(total(run1)).toBe(p.totals.after)
    for (const l of IN_APP) expect(run1.get(uid(5, l.n)) ?? 0).toBe(run0.get(uid(5, l.n)) ?? 0)
    // And a repeat of this month's run, or a late one for last month, finds nothing new.
    for (const m of [0, -1]) for (const id of (await billingRun(monthStart(m), TODAY)).keys()) expect(id.startsWith('00000005')).toBe(true)

    const all = await everything()
    const again = await preview(files)
    expect({ writes: again.writes, loads: again.counts.loads, new: again.counts.new, ask: again.counts.cannot_match }).toEqual({ writes: 0, loads: 0, new: 0, ask: 0 })
    const second = await send('load', { files: upload(files), plan_hash: again.plan_hash })
    expect([second.status, second.body.data.loaded]).toEqual([200, null])
    expect(await everything()).toEqual(all)
  }, 90_000)

  it('accepting every difference settles them all, and the second time nothing is left', async () => {
    const files = paperFiles()
    const p = await preview(files)
    const decisions: Decisions = Object.fromEntries(p.records.map((r) => [r.key, { fields: Object.fromEntries(r.fields.filter((f) => f.status === 'different' && !f.blocked).map((f) => [f.field, 'file' as const])) }]))
    const run0 = await billingRun(NEXT, NEXT)
    const r = await load(files, decisions)
    expect([r.status, r.body.error]).toEqual([200, undefined])
    expect(r.body.data.records.filter((x) => IN_APP.some((l) => x.title.startsWith(l.tenant)) && x.bill && x.bill.before !== x.bill.after)).toEqual([])
    const run1 = await billingRun(NEXT, NEXT)
    for (const l of IN_APP) expect(run1.get(uid(5, l.n)) ?? 0).toBe(run0.get(uid(5, l.n)) ?? 0)
    const again = await preview(files)
    expect(again.records.filter((x) => x.status !== 'same').map((x) => [x.kind, x.title, x.status, x.fields.filter((f) => f.status !== 'same').map((f) => f.field)])).toEqual([])
    expect(again.writes).toBe(0)
  }, 60_000)

  it('keeps where each value came from', async () => {
    await load(paperFiles())
    const [l] = await rows<{ id: string }>(`SELECT l.id FROM leases l JOIN tenants t ON t.id = l.tenant_id WHERE t.name LIKE '${tenantName(149)}%'`)
    const res = await sb.request(`/api/company-data/sources/leases/${l.id}`)
    const [s] = ((await res.json()) as { data: Record<string, unknown>[] }).data
    expect(s).toMatchObject({ action: 'added', source_name: 'Lease 149', source_place: 'p. 3', quote: 'Tenant shall pay', confidence: 'high', details: { signed_on: LEASES[149].start } })
    expect(await rows('SELECT DISTINCT loaded_by FROM company_loads')).toEqual([{ loaded_by: 'admin@example.com' }])
  })
})

/** One property the app has, so each test reads on its own. */
const only = (...keep: number[]): Files => {
  const f = paperFiles()
  const props = new Set(keep.map((n) => PROPERTIES[LEASES[n].property].paper))
  return { ...f, companies: [], properties: f.properties.filter((p) => props.has(p.property as string)), units: f.units.filter((u, i) => props.has(u.property as string) && keep.includes(i)), tenants: f.tenants.filter((_, i) => keep.includes(i)), leases: f.leases.filter((_, i) => keep.includes(i)), vendors: [], loans: [], insurance: [], property_tax: [] }
}
const accept = (r: PlanRecord, ...fields: string[]): Decisions => ({ [r.key]: { fields: Object.fromEntries(fields.map((f) => [f, 'file' as const])) } })

describe('a lease the app has', () => {
  it('keeps its rent unless the new one is accepted, and then changes only from next month', async () => {
    const f = only(0)
    Object.assign(f.leases[0], { base_rent_monthly: '1900.00' })
    f.rent_steps = [{ lease_key: leaseKey(0), from: LEASES[0].start, to: monthEnd(5), base_rent_monthly: '1900.00' }, { lease_key: leaseKey(0), from: monthStart(6), to: '', base_rent_monthly: '2000.00' }]
    const p = await preview(f)
    expect(lease(p, 0)).toMatchObject({ status: 'different', loads: false, bill: { before: 180000, after: 180000 } })
    expect(field(lease(p, 0), 'rent')).toMatchObject({ app: '$1,500.00 a month', use: 'keep' })
    expect(p.writes).toBe(0)

    const d = accept(lease(p, 0), 'rent')
    const q = await preview(f, d)
    expect(lease(q, 0).bill).toMatchObject({ before: 180000, after: 220000, this_month: null })
    expect((await load(f, d)).status).toBe(200)
    expect((await billingRun(NEXT, NEXT)).get(uid(5, 0))).toBe(220000)
    // This month and last month still work out to what was billed.
    for (const m of [0, -1]) expect((await billingRun(monthStart(m), TODAY)).get(uid(5, 0))).toBe(180000)
    const again = await preview(f)
    expect(field(lease(again, 0), 'rent').status).toBe('same')
    // The app shows today's rent until the new one starts.
    expect(await rows(`SELECT base_rent_monthly::text r FROM leases WHERE id = '${uid(5, 0)}'`)).toEqual([{ r: '1500' }])
  })

  it('compares the total on top of rent, so a different split is not a second charge', async () => {
    const f = only(0)
    Object.assign(f.leases[0], { cam_monthly: '200.00', tax_monthly: '60.00', insurance_monthly: '40.00' })
    const p = await preview(f)
    expect(field(lease(p, 0), 'extras')).toMatchObject({ status: 'same', note: expect.stringContaining('totals agree') })
    Object.assign(f.leases[0], { tax_monthly: '90.00' })
    const q = await preview(f)
    const d = accept(lease(q, 0), 'extras')
    expect(lease(await preview(f, d), 0).bill).toMatchObject({ before: 180000, after: 183000 })
    expect((await load(f, d)).status).toBe(200)
    expect((await billingRun(NEXT, NEXT)).get(uid(5, 0))).toBe(183000)
    expect((await billingRun(monthStart(0), TODAY)).get(uid(5, 0))).toBe(180000)
    expect((await preview(f)).writes).toBe(0)
    expect(field(lease(await preview(f), 0), 'extras').status).toBe('same')
  })

  it('a longer term bills on, and the months missed between are not billed', async () => {
    const f = only(10)
    const p0 = await preview(f)
    expect(lease(p0, 10).bill).toMatchObject({ before: 0, after: 0 })
    Object.assign(f.leases[0], { end: monthEnd(24) })
    const p = await preview(f)
    expect(field(lease(p, 10), 'end_date')).toMatchObject({ status: 'different', blocked: null, note: expect.stringContaining('not billed') })
    const d = accept(lease(p, 10), 'end_date')
    const due = (LEASES[10].rent + LEASES[10].cam) * 100
    expect(lease(await preview(f, d), 10).bill).toMatchObject({ before: 0, after: due, this_month: null })
    expect((await load(f, d)).status).toBe(200)
    expect((await billingRun(NEXT, NEXT)).get(uid(5, 10))).toBe(due)
    for (const m of [0, -1]) expect((await billingRun(monthStart(m), TODAY)).get(uid(5, 10)) ?? 0).toBe(0)
    expect(await rows(`SELECT expiration_date::text e FROM renewals WHERE lease_id = '${uid(5, 10)}'`)).toEqual([{ e: monthEnd(24) }])
    expect((await preview(f)).writes).toBe(0)
  })

  it('a schedule already in the app is continued, not replaced, when only the end moves', async () => {
    const end = LEASES[0].end
    await sb.pg.exec(`INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source) VALUES ('${uid(5, 0)}', '${LEASES[0].start}', '${end}', 1500, 'manual');
      INSERT INTO lease_recurring_charges (lease_id, type, description, amount_monthly, effective_start, effective_end, source) VALUES ('${uid(5, 0)}', 'utility_water', 'Water', 25, '${LEASES[0].start}', '${end}', 'manual')`)
    const f = only(0)
    const longer = iso(Number(end.slice(0, 4)) + 1, 12, 31)
    Object.assign(f.leases[0], { end: longer })
    const p = await preview(f)
    expect((await load(f, accept(lease(p, 0), 'end_date'))).status).toBe(200)
    expect(await rows(`SELECT count(*)::int n, bool_and(superseded_at IS NULL) live, max(effective_end)::text e FROM lease_rent_schedule WHERE lease_id = '${uid(5, 0)}'`)).toEqual([{ n: 2, live: true, e: longer }])
    expect(await rows(`SELECT max(effective_end)::text e FROM lease_recurring_charges WHERE lease_id = '${uid(5, 0)}'`)).toEqual([{ e: longer }])
    expect((await billingRun(NEXT, NEXT)).get(uid(5, 0))).toBe(182500)
  })
})

describe('bills after a load are the bills it showed', () => {
  // An independent, simpler reckoning: whole months only, one rent and one total on top of it.
  const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  it.each([1, 2, 3])('whatever is accepted (seed %i)', async (seed) => {
    const r = rng(seed * 7919)
    const at = (n: number) => Math.floor(r() * n)
    const f = paperFiles()
    const expected = new Map<string, (m: string) => number>()
    const accepted: Decisions = {}
    f.leases.forEach((l, i) => {
      const lease0 = LEASES[i]
      const mine = IN_APP.includes(lease0)
      const take = { rent: r() < 0.6, extras: r() < 0.6, end_date: r() < 0.6 }
      const [rent, step, cam, tax] = [1000 + at(3000), at(2) ? 100 + at(400) : 0, at(4) * 50, at(3) * 25]
      const stepAt = monthStart(2 + at(4))
      const end = monthEnd(6 + at(40))
      Object.assign(l, { base_rent_monthly: `${rent}.00`, cam_monthly: `${cam}.00`, tax_monthly: `${tax}.00`, end })
      if (step) f.rent_steps.push({ lease_key: leaseKey(i), from: lease0.start, to: '', base_rent_monthly: `${rent}.00` }, { lease_key: leaseKey(i), from: stepAt, to: '', base_rent_monthly: `${rent + step}.00` })
      const paper = (m: string) => rent + (step && m >= stepAt ? step : 0)
      expected.set(String(l.tenant), (m) => {
        const last = !mine || take.end_date ? end : lease0.end
        if (m > last) return 0
        const gone = mine && lease0.end < m
        // Past the app's own end, the files' rent is the only one there is.
        const base = !mine || take.rent || gone ? paper(m) : lease0.rent
        return (base + (!mine || take.extras ? cam + tax : lease0.cam)) * 100
      })
      if (mine) accepted[String(l.tenant)] = { fields: Object.fromEntries(Object.entries(take).filter(([, v]) => v).map(([k]) => [k, 'file' as const])) }
    })
    const p0 = await preview(f)
    const decisions: Decisions = Object.fromEntries(p0.records.filter((x) => x.kind === 'lease' && accepted[x.title]).map((x) => [x.key, accepted[x.title]]))
    const p = await preview(f, decisions)
    // An answer that could not stand is said to be blocked, and is not counted on.
    const stuck = new Set(p.records.filter((x) => x.kind === 'lease' && (x.fields.some((y) => y.blocked && accepted[x.title]?.fields?.[y.field] === 'file') || x.problems.length)).map((x) => x.title))
    expect(stuck.size).toBeLessThan(20)
    const was = [await billingRun(monthStart(0), TODAY), await billingRun(monthStart(-1), TODAY)]
    const r1 = await send('load', { files: upload(f), decisions, plan_hash: p.plan_hash })
    expect([r1.status, r1.body.error]).toEqual([200, undefined])
    const ids = new Map((await rows<{ id: string; name: string }>(`SELECT l.id, t.name FROM leases l JOIN tenants t ON t.id = l.tenant_id`)).map((x) => [x.name.toUpperCase().replace(', LLC', ''), x.id]))
    for (const m of [1, 2, 4, 7]) {
      const run = await billingRun(monthStart(m), monthStart(m))
      for (const [who, due] of expected) {
        if (stuck.has(who)) continue
        const id = ids.get(who.toUpperCase().replace(', LLC', ''))!
        expect([who, m, run.get(id) ?? 0]).toEqual([who, m, due(monthStart(m))])
        if (m === 1) expect([who, p.records.find((x) => x.kind === 'lease' && x.title === who)!.bill!.after]).toEqual([who, run.get(id) ?? 0])
      }
    }
    // Nothing reaches back.
    expect([await billingRun(monthStart(0), TODAY), await billingRun(monthStart(-1), TODAY)]).toEqual(was)
    expect((await preview(f)).writes).toBe(0)
  }, 90_000)

  it('a new tenant after a lease that ended: the next run closes the old one and bills the new one', async () => {
    const f = only(10)
    Object.assign(f.tenants[0], { tenant: 'Next Door Pottery' })
    Object.assign(f.leases[0], { tenant: 'Next Door Pottery', start: monthStart(-1), end: monthEnd(20) })
    const p = await preview(f)
    const due = (LEASES[10].rent + LEASES[10].cam) * 100
    expect(find(p, 'lease', 'Next Door')).toMatchObject({ status: 'new', loads: true, bill: { before: 0, after: due, this_month: null } })
    expect((await load(f)).status).toBe(200)
    expect(total(await billingRun(NEXT, NEXT))).toBe(p.totals.after)
    expect(await rows(`SELECT status FROM leases WHERE id = '${uid(5, 10)}'`)).toEqual([{ status: 'active' }])
  })

  it('an older lease does not come back beside the one that followed it', async () => {
    const f = only(5)
    Object.assign(f.leases[0], { unit: '101', start: iso(2010, 1, 1), end: iso(2012, 12, 31) })
    expect(lease(await preview(f), 5)).toMatchObject({ status: 'refused', problems: [expect.stringMatching(/already has the lease that follows/)] })
  })

  it('a month QuickBooks still covers is not billed, before or after', async () => {
    await sb.pg.exec(`SET session_replication_role = replica; INSERT INTO balance_forwards (lease_id, as_of, qb_balance, app_balance, amount, created_by) VALUES ('${uid(5, 0)}', '${NEXT}', 5, 0, 5, 'x'); SET session_replication_role = DEFAULT`)
    expect(lease(await preview(only(0)), 0).bill).toMatchObject({ before: 0, after: 0, why: expect.stringContaining('QuickBooks') })
    expect((await billingRun(NEXT, NEXT)).get(uid(5, 0))).toBe(0)
  })
})

describe('a schedule that already runs past the lease', () => {
  it('is used first when the lease is extended', async () => {
    const f = only(0)
    await sb.pg.exec(`INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source) VALUES ('${uid(5, 0)}', '${LEASES[0].start}', '${monthEnd(40)}', 1500, 'manual'); UPDATE leases SET end_date = '${monthEnd(1)}' WHERE id = '${uid(5, 0)}'`)
    f.leases[0].end = monthEnd(50)
    const p = await preview(f)
    expect((await load(f, accept(lease(p, 0), 'end_date'))).status).toBe(200)
    expect(await rows(`SELECT effective_start::text s, effective_end::text e FROM lease_rent_schedule WHERE lease_id = '${uid(5, 0)}' ORDER BY 1`)).toEqual([{ s: LEASES[0].start, e: monthEnd(40) }, { s: monthStart(41), e: monthEnd(50) }])
    expect((await billingRun(monthStart(3), monthStart(3))).get(uid(5, 0))).toBe(180000)
  })
})

describe('what only a person can settle', () => {
  it('a tenant renamed since: asked, then one tenant and one lease', async () => {
    const f = only(0)
    f.tenants[0].tenant = 'Brand New Signs LLC'
    f.leases[0].tenant = 'Brand New Signs LLC'
    const p = await preview(f)
    const t = find(p, 'tenant', 'Brand New Signs')
    expect(t).toMatchObject({ status: 'cannot_match', loads: false, candidates: [{ id: uid(4, 0) }] })
    expect(find(p, 'lease', 'Brand New Signs').status).toBe('cannot_match')
    expect(p.writes).toBe(0)
    // A new tenant in an occupied unit is refused, not doubled up.
    expect(find(await preview(f, { [t.key]: { as: 'new' } }), 'lease', 'Brand New Signs')).toMatchObject({ status: 'refused', problems: [expect.stringMatching(/already has a lease/)] })
    const same: Decisions = { [t.key]: { as: uid(4, 0), fields: { name: 'file' } } }
    const q = await preview(f, same)
    expect(find(q, 'lease', 'Brand New Signs')).toMatchObject({ answer: uid(5, 0), bill: { before: 180000, after: 180000 } })
    expect((await load(f, same)).status).toBe(200)
    expect(await rows(`SELECT name FROM tenants WHERE id = '${uid(4, 0)}'`)).toEqual([{ name: 'Brand New Signs LLC' }])
    expect(await rows('SELECT (SELECT count(*)::int FROM tenants) t, (SELECT count(*)::int FROM leases) l')).toEqual([{ t: 70, l: 70 }])
    expect((await preview(f)).writes).toBe(0)
  })

  it('a unit split in two: asked at each step, the lease moves, and the tenant is billed once', async () => {
    const f = only(0)
    f.units = [{ ...f.units[0], unit: '101A', sf: 3000 }, { ...f.units[0], unit: '101B', sf: 2000, status: 'vacant' }]
    f.leases[0].unit = '101A'
    const p = await preview(f)
    const [a, b] = [find(p, 'unit', '101A'), find(p, 'unit', '101B')]
    expect([a.status, b.status, lease(p, 0).status, p.writes]).toEqual(['cannot_match', 'cannot_match', 'cannot_match', 0])
    const split: Decisions = { [a.key]: { as: 'new' }, [b.key]: { as: 'new' } }
    const q = await preview(f, split)
    const l = lease(q, 0)
    expect(l).toMatchObject({ status: 'cannot_match', candidates: [{ id: uid(5, 0) }], problems: [expect.stringMatching(/unit Suite 101/)] })
    const moved: Decisions = { ...split, [l.key]: { as: uid(5, 0), fields: { unit_id: 'file' } } }
    expect(lease(await preview(f, moved), 0).bill).toMatchObject({ before: 180000, after: 180000 })
    expect((await load(f, moved)).status).toBe(200)
    expect(await rows(`SELECT u.suite, u.status FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = '${uid(5, 0)}'`)).toEqual([{ suite: '101A', status: 'occupied' }])
    expect(total(await billingRun(NEXT, NEXT))).toBe(IN_APP.filter((x) => x.end > NEXT).reduce((n, x) => n + (x.rent + x.cam) * 100, 0))
    expect(await rows(`SELECT count(*)::int n FROM units WHERE id = '${uid(3, 0)}'`)).toEqual([{ n: 1 }])
    expect((await preview(f)).writes).toBe(0)
  })

  it('papers that disagree about rent hold a new lease back until one is picked', async () => {
    const f = only(5)
    f.leases.push({ ...f.leases[0], base_rent_monthly: '9999.00', source_name: 'Rent roll' })
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ status: 'new', loads: false, ask: true, disputes: [{ column: 'base_rent_monthly', picked: null, options: [{ text: '1685.00' }, { text: '9999.00' }] }] })
    const q = await preview(f, { [lease(p, 5).key]: { picks: { base_rent_monthly: 0 } } })
    expect(lease(q, 5)).toMatchObject({ loads: true, bill: { before: 0, after: (LEASES[5].rent + LEASES[5].cam) * 100 } })
  })

  it('a row of conflicts.csv holds back the lease it names', async () => {
    const f = only(5)
    f.conflicts = [{ record: leaseKey(5), field: 'base_rent_monthly', value_a: '1685.00', source_a: 'Lease', value_b: '1700.00', source_b: 'Rent roll', note: 'Rent roll is newer' }, { record: 'Something else', field: 'roof', value_a: 'old', source_a: 'x', value_b: 'new', source_b: 'y', note: '' }]
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ loads: false, ask: true })
    expect(p.loose_conflicts).toHaveLength(1)
    const q = await preview(f, { [lease(p, 5).key]: { picks: { base_rent_monthly: 1 } } })
    expect(field(lease(q, 5), 'rent').file).toBe('$1,700.00 a month')
  })

  it('rent steps that contradict the lease row are not chosen between', async () => {
    const f = only(5)
    f.rent_steps = [{ lease_key: leaseKey(5), from: LEASES[5].start, to: LEASES[5].end, base_rent_monthly: '1800.00' }]
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ loads: false, problems: [expect.stringMatching(/1,685.00.*1,800.00/)] })
    expect(lease(await preview(f, { [lease(p, 5).key]: { picks: { rent_source: 0 } } }), 5)).toMatchObject({ loads: true, bill: { after: (1800 + LEASES[5].cam) * 100 } })
    expect(lease(await preview(f, { [lease(p, 5).key]: { picks: { rent_source: 1 } } }), 5)).toMatchObject({ loads: true, bill: { after: (LEASES[5].rent + LEASES[5].cam) * 100 } })
  })
})

describe('refusals', () => {
  const one = async (change: Record<string, string>, n = 5) => { const f = only(n); Object.assign(f.leases[0], change); return find(await preview(f), 'lease', '') }
  it.each<[string, Record<string, string>, RegExp]>([
    ['a bad date', { start: '2024-02-30' }, /start date is not a real date/], ['an end before the start', { start: '2027-01-01', end: '2026-01-01' }, /ends .* before it starts/], ['rent below zero', { base_rent_monthly: '-100' }, /below zero/],
    ['an unknown property', { property: '9 Nowhere Rd' }, /property .*not in the files and not in the app/], ['an unknown unit', { unit: '999' }, /unit .*not in the files and not in the app/], ['rent over the app’s limit', { base_rent_monthly: '50000.01' }, /over the app/],
    ['no rent', { base_rent_monthly: '' }, /No monthly rent/], ['no start', { start: '' }, /no start date/],
  ])('%s', async (_, change, why) => {
    const r = await one(change)
    expect(r).toMatchObject({ status: 'refused', loads: false })
    expect(r.problems.join(' ')).toMatch(why)
  })
  it('two leases on one unit at once, in the files or against the app', async () => {
    const f = only(5, 4)
    f.leases.find((l) => String(l.tenant).startsWith(tenantName(5)))!.unit = '105'
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ status: 'refused', problems: [expect.stringMatching(/two leases on this unit/)] })
    f.leases = f.leases.filter((l) => String(l.tenant).startsWith(tenantName(5)))
    expect(lease(await preview(f), 5)).toMatchObject({ status: 'refused', problems: [expect.stringMatching(/already has a lease on this unit/i)] })
  })
  it('a row with a taxpayer id is left out, and a confidential name stops the load', async () => {
    const f = only(5)
    f.vendors = [{ vendor: 'Example Paving', address: 'EIN 12-3456789' }]
    const p = await preview(f)
    expect(p.refused).toHaveLength(1)
    expect(JSON.stringify(p)).not.toContain('3456789')
    f.vendors = [{ vendor: 'Zzyzx-Quarry Paving' }]
    const q = await preview(f)
    expect(q.blocking).toHaveLength(1)
    expect((await send('load', { files: upload(f), plan_hash: q.plan_hash })).status).toBe(422)
    expect(await rows('SELECT count(*)::int n FROM company_loads')).toEqual([{ n: 0 }])
  })
  it('with no confidential list, nothing is taken in', async () => {
    const keep = sb.env.CONFIDENTIAL_TERMS
    sb.env.CONFIDENTIAL_TERMS = ''
    try { expect((await send('preview', { files: upload(only(5)) })).status).toBe(503) } finally { sb.env.CONFIDENTIAL_TERMS = keep }
  })
  it('only an admin', async () => {
    for (const admin of [null, { id: uid(9, 9), email: 'tenant@example.com' }]) for (const path of ['preview', 'load']) expect([401, 403]).toContain((await sb.request(`/api/company-data/${path}`, { body: { files: upload(only(5)) }, admin })).status)
  })
})

describe('all or nothing', () => {
  it('a failure halfway leaves nothing behind', async () => {
    const f = paperFiles()
    // The database refuses one of the last leases, after hundreds of rows were written.
    await sb.pg.exec(`CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.base_rent_monthly = ${LEASES[148].rent} AND NEW.start_date = '${LEASES[148].start}' THEN RAISE EXCEPTION 'secret detail'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_refuse BEFORE INSERT ON leases FOR EACH ROW EXECUTE FUNCTION test_refuse()`)
    try {
      const before = await everything()
      const r = await load(f)
      expect([r.status, r.body.error]).toEqual([500, 'The load failed and nothing was saved.'])
      expect(await everything()).toEqual(before)
    } finally { await sb.pg.exec('DROP TRIGGER test_refuse ON leases; DROP FUNCTION test_refuse()') }
    expect((await load(f)).status).toBe(200)
  }, 60_000)

  it('a change made after the preview stops the load', async () => {
    const f = only(0)
    f.leases[0].base_rent_monthly = '1900.00'
    const d = accept(lease(await preview(f), 0), 'rent')
    const p = await preview(f, d)
    await sb.pg.exec(`UPDATE leases SET base_rent_monthly = 1550 WHERE id = '${uid(5, 0)}'`)
    expect((await send('load', { files: upload(f), decisions: d, plan_hash: p.plan_hash })).status).toBe(409)
    expect(await rows('SELECT count(*)::int n FROM company_loads')).toEqual([{ n: 0 }])
  })

  it('the database refuses a stale state, another table, another column and a deletion', async () => {
    await sb.pg.exec(`UPDATE leases SET status = 'pending' WHERE id = '${uid(5, 1)}'`)
    const [{ s }] = await rows<{ s: string }>('SELECT company_load_state() s')
    const call = (ops: object[], state = s) => sb.client.rpc('apply_company_load', { p: { state, loaded_by: 'x', plan_hash: 'a'.repeat(64), files: [], items: [], ops } })
    const vendor = { op: 'insert', table: 'vendors', id: uid(7, 1), row: { id: uid(7, 1), name: 'Y' } }
    expect((await call([vendor], 'old')).error?.message).toMatch(/something in the app changed/)
    expect((await call([{ op: 'insert', table: 'charges', id: uid(7, 1), row: { amount: 5 } }])).error?.message).toMatch(/may not write to charges/)
    expect((await call([{ op: 'update', table: 'leases', id: uid(5, 0), row: { status: 'expired' } }])).error?.message).toMatch(/may not write leases.status/)
    expect((await call([{ op: 'update', table: 'leases', id: uid(5, 0), row: { autopay_enabled: true } }])).error?.message).toMatch(/may not write/)
    expect((await call([{ op: 'delete', table: 'vendors', id: uid(6, 1), row: { name: 'x' } }])).error?.message).toMatch(/may not write to vendors/)
    expect((await call([vendor, { op: 'update', table: 'leases', id: uid(5, 1), row: { unit_id: uid(3, 0) } }])).error?.message).toMatch(/two leases at the same time/)
    expect(await rows(`SELECT count(*)::int n FROM vendors`)).toEqual([{ n: 1 }])
    for (const t of ['company_loads', 'company_load_items']) expect((await sb.client.from(t).delete().neq('id', uid(9, 9))).error?.message).toMatch(/permission denied/)
  })
})

describe('who can reach the new tables', () => {
  it('row level security is on, nobody but the service role has any right, and it cannot truncate', async () => {
    const T = ['company_details', 'property_facts', 'property_loans', 'property_insurance_policies', 'property_tax_bills', 'property_record_links', 'record_questions', 'company_loads', 'company_load_items']
    for (const t of T) {
      expect(await rows(`SELECT relrowsecurity r, (SELECT count(*)::int FROM pg_policies WHERE tablename = '${t}') p FROM pg_class WHERE relname = '${t}'`)).toEqual([{ r: true, p: 0 }])
      for (const role of ['anon', 'authenticated']) expect(await rows(`SELECT has_table_privilege('${role}', '${t}', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') x`)).toEqual([{ x: false }])
      expect(await rows(`SELECT has_table_privilege('service_role', '${t}', 'TRUNCATE, TRIGGER, REFERENCES, MAINTAIN') x, has_table_privilege('service_role', '${t}', 'SELECT') s`)).toEqual([{ x: false, s: true }])
    }
    for (const f of ['apply_company_load(jsonb)', 'company_load_state()', 'company_load_columns(text, boolean)']) expect(await rows(`SELECT has_function_privilege('anon', '${f}', 'EXECUTE') a, has_function_privilege('authenticated', '${f}', 'EXECUTE') b, has_function_privilege('service_role', '${f}', 'EXECUTE') c`)).toEqual([{ a: false, b: false, c: true }])
  })
})

describe('options, amendments and property records', () => {
  it('load once, feed the critical dates, and stay as they are the second time', async () => {
    const f = only(5)
    const by = monthStart(3)
    f.options = [{ lease_key: leaseKey(5), kind: 'renewal', notice_by: by, terms: 'One 5-year option' }, { lease_key: leaseKey(5), kind: 'purchase', notice_by: '', terms: 'At appraised value' }]
    f.amendments = [{ lease_key: leaseKey(5), number: '1', signed_on: monthStart(-6), what_changed: 'Rent changed' }]
    const all = paperFiles()
    Object.assign(f, { loans: all.loans, insurance: all.insurance, property_tax: all.property_tax })
    expect((await load(f)).status).toBe(200)
    expect((await rows(`SELECT date_type, critical_date::text d FROM critical_dates WHERE date_type IN ('option_notice', 'loan_maturity', 'policy_expiration', 'property_tax_due') ORDER BY 1`)))
      .toEqual([{ date_type: 'loan_maturity', d: monthStart(4) }, { date_type: 'option_notice', d: by }, { date_type: 'policy_expiration', d: monthStart(2) }, { date_type: 'property_tax_due', d: monthStart(1) }])
    // What the tenant can see of an amendment is its name and date only.
    expect(await rows('SELECT description FROM lease_amendments')).toEqual([{ description: 'Amendment 1' }])
    expect((await preview(f)).writes).toBe(0)
  })

  it('are read and edited on the property', async () => {
    const p = uid(2, 0)
    const add = await sb.request(`/api/property-records/${p}/tax-bills`, { body: { tax_year: 2026, tax_cents: 123456, due_on: monthStart(1) } })
    expect(add.status).toBe(201)
    const { data } = await add.json() as { data: { id: string } }
    expect((await sb.request(`/api/property-records/tax-bills/${data.id}`, { method: 'PUT', body: { tax_year: 2026, tax_cents: 123456, due_on: monthStart(1), paid_on: TODAY } })).status).toBe(200)
    expect(await rows(`SELECT count(*)::int n FROM critical_dates WHERE date_type = 'property_tax_due'`)).toEqual([{ n: 0 }])
    expect((await sb.request(`/api/property-records/${p}/facts`, { method: 'PUT', body: { year_built: 1985, holding: 'owned' } })).status).toBe(200)
    expect((await sb.request(`/api/property-records/company/${uid(1, 0)}`, { method: 'PUT', body: { state: 'OH', is_active: true } })).status).toBe(200)
    const got = await (await sb.request(`/api/property-records/${p}`)).json() as { data: { facts: { year_built: number }; company: { details: { state: string } }; tax_bills: unknown[] } }
    expect(got.data).toMatchObject({ facts: { year_built: 1985 }, company: { details: { state: 'OH' } }, tax_bills: [{ paid_on: TODAY }] })
    expect((await sb.request(`/api/property-records/${p}/loans`, { body: { lender: 'Bank', start_date: '2026-01-01', maturity_date: '2025-01-01' } })).status).toBe(422)
    expect((await sb.request(`/api/property-records/${p}/loans`, { body: { lender: 'Bank', notes: 'acct 000123456789' } })).status).toBe(422)
  })
})
