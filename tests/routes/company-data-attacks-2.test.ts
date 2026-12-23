// Attacks on what the loader gained for real papers: disagreements already weighed, questions for the owner, papers over
// several properties, exempt paper names, units with no size, and month-to-month leases elsewhere in the app. Invented data.
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { LEASES, leaseKey, monthEnd, monthStart, paperFiles, PROPERTIES, seedApp, tenantName, uid, upload, type Files } from '../fixtures/company-data'
import type { Preview } from '../../src/pages/company-data/company-data-helpers'
import type { Decisions } from '../../server/lib/company-data/groups'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ CONFIDENTIAL_TERMS: 'zzyzx quarry' }) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); await seedApp(sb) })

const send = async (path: string, body: object) => { const r = await sb.request(`/api/company-data/${path}`, { body }); return { status: r.status, body: await r.json() as { data: Preview; error?: string } } }
const preview = async (files: Files, decisions: Decisions = {}) => { const r = await send('preview', { files: upload(files), decisions }); expect(r.body.error).toBeUndefined(); return r.body.data }
const load = async (files: Files, decisions: Decisions = {}) => { const p = await preview(files, decisions); const r = await send('load', { files: upload(files), decisions, plan_hash: p.plan_hash }); expect([r.status, r.body.error]).toEqual([200, undefined]); return r.body.data }
const rows = async <T = Record<string, unknown>>(sql: string) => (await sb.pg.query<T>(sql)).rows
const find = (p: Preview, kind: string, title: string) => { const r = p.records.find((x) => x.kind === kind && x.title.includes(title)); if (!r) throw new Error(`no ${kind} ${title}`); return r }
const lease = (p: Preview, n: number) => find(p, 'lease', tenantName(n))
const only = (...keep: number[]): Files => {
  const f = paperFiles()
  const props = new Set(keep.map((n) => PROPERTIES[LEASES[n].property].paper))
  return { ...f, companies: [], properties: f.properties.filter((p) => props.has(p.property as string)), units: f.units.filter((_, i) => keep.includes(i)), tenants: f.tenants.filter((_, i) => keep.includes(i)), leases: f.leases.filter((_, i) => keep.includes(i)), vendors: [], loans: [], insurance: [], property_tax: [] }
}
const conflict = (n: number, over: Record<string, string>) => ({
  record: leaseKey(n), field: 'base_rent_monthly', value_a: '1685.00', source_a: 'Lease', value_b: '1700.00', source_b: 'Rent roll', note: '', value_used: '1685.00', why_used: '', money_at_stake: '', key_date: '', owner_must_answer: 'no', question: '',
  property: '', unit: '', tenant: '', id: '', ...over,
})
const questions = () => rows('SELECT field, value_used, confirmed_by FROM record_questions ORDER BY question')

describe('a settled disagreement', () => {
  it('that says in words what was used does not pick the first paper when the rows differ', async () => {
    const f = only(5)
    f.leases.push({ ...f.leases[0], base_rent_monthly: '1700.00', source_name: 'Rent roll' })
    f.conflicts = [conflict(5, { value_used: 'the newer one' })]
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ loads: false, ask: true, disputes: [{ column: 'base_rent_monthly', picked: null }] })
    expect(lease(await preview(f, { [lease(p, 5).key]: { picks: { base_rent_monthly: 1 } } }), 5)).toMatchObject({ loads: true, bill: { after: 170000 + LEASES[5].cam * 100 } })
  })
  it('listed twice with two answers holds the lease until a person picks', async () => {
    const f = only(5)
    f.leases[0].base_rent_monthly = '1700.00'
    f.conflicts = [conflict(5, { owner_must_answer: 'yes', question: 'Which?', value_used: '1685.00', id: 'a' }), conflict(5, { value_a: '1750.00', value_used: '1700.00', owner_must_answer: 'yes', question: 'Which now?', id: 'b' })]
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ loads: false, ask: true, disputes: [{ column: 'base_rent_monthly', picked: null }] })
    const at = lease(p, 5).disputes[0].options.findIndex((o) => o.text === '1750.00')
    const d: Decisions = { [lease(p, 5).key]: { picks: { base_rent_monthly: at } } }
    expect(lease(await preview(f, d), 5)).toMatchObject({ loads: true, bill: { after: 175000 + LEASES[5].cam * 100 } })
    await load(f, d)
    expect((await questions()).map((q) => q.value_used)).toEqual(['1750.00', '1750.00'])
  })
  it('that names only a unit with two leases is not put on the first of them', async () => {
    const f = only(5)
    f.leases[0].end = monthEnd(3)
    f.tenants.push({ ...f.tenants[0], tenant: 'Next Door Pottery', email: '' })
    f.leases.push({ ...f.leases[0], lease_key: 'later', tenant: 'Next Door Pottery', start: monthStart(4), end: monthEnd(30), base_rent_monthly: '2000.00' })
    f.conflicts = [conflict(5, { record: 'Rent of the suite', property: PROPERTIES[0].paper, unit: '106', owner_must_answer: 'yes', question: 'Which?', value_a: '2000.00', value_b: '2100.00', value_used: '2100.00' })]
    const p = await preview(f)
    expect(lease(p, 5).bill).toMatchObject({ after: (LEASES[5].rent + LEASES[5].cam) * 100 })
    expect(find(p, 'unit', '106').settled).toMatchObject([{ question: 'Which?' }])
  })
})

describe('a question for the owner', () => {
  const asked = (over: Record<string, string> = {}) => conflict(0, { value_a: '1500.00', value_b: '1900.00', value_used: '1900.00', owner_must_answer: 'yes', question: 'Did the rent go up?', ...over })
  it('on a lease the app has says what the app has, not the figure that was not taken', async () => {
    const f = only(0)
    f.conflicts = [asked()]
    expect(lease(await preview(f), 0).settled[0].used).toMatch(/1,500\.00.*in the app/)
    // Picking the paper's figure without accepting the change confirms nothing.
    const d: Decisions = { [lease(await preview(f), 0).key]: { picks: { base_rent_monthly: 1 } } }
    await load(f, d)
    expect(await questions()).toEqual([{ field: 'base_rent_monthly', value_used: expect.stringMatching(/1,500\.00/), confirmed_by: null }])
  })
  it('accepted and picked is confirmed with the figure the app now has', async () => {
    const f = only(0)
    f.conflicts = [asked()]
    await load(f, { [lease(await preview(f), 0).key]: { picks: { base_rent_monthly: 1 }, fields: { rent: 'file' } } })
    expect(await questions()).toEqual([{ field: 'base_rent_monthly', value_used: '1900.00', confirmed_by: 'admin@example.com' }])
  })
  it('listed twice is one question, and the load goes through', async () => {
    const f = only(0)
    f.conflicts = [asked(), asked()]
    await load(f)
    expect(await questions()).toHaveLength(1)
  })
  it('is not hidden by another one confirmed under the same number in an older list', async () => {
    const f = only(0)
    f.conflicts = [asked({ id: '1' })]
    await load(f)
    const [q] = await rows<{ id: string }>('SELECT id FROM record_questions')
    await sb.request(`/api/company-data/questions/${q.id}/confirm`, { body: {} })
    f.conflicts = [asked({ id: '1', field: 'deposit', value_a: '1000.00', value_b: '2000.00', value_used: '1000.00', question: 'Which deposit?' }), asked({ id: '2' })]
    await load(f)
    expect((await questions()).map((x) => [x.field, x.confirmed_by])).toEqual([['base_rent_monthly', 'admin@example.com'], ['deposit', null]])
  })
  it('an answer cannot carry a confidential name, and only an admin confirms', async () => {
    const f = only(0)
    f.conflicts = [asked()]
    await load(f)
    const [q] = await rows<{ id: string }>('SELECT id FROM record_questions')
    expect((await sb.request(`/api/company-data/questions/${q.id}/confirm`, { body: { answer: 'As agreed with Zzyzx Quarry' } })).status).toBe(422)
    for (const admin of [null, { id: uid(9, 9), email: 'tenant@example.com' }]) {
      expect([401, 403]).toContain((await sb.request(`/api/company-data/questions/${q.id}/confirm`, { body: {}, admin })).status)
      expect([401, 403]).toContain((await sb.request('/api/company-data/questions', { admin })).status)
    }
    expect((await questions())[0].confirmed_by).toBeNull()
  })
})

describe('the names of papers', () => {
  it.each(['W9_SSN_123456789.pdf', 'W9_EIN_123456789.pdf', '123_45_6789.pdf', 'EIN 12-3456789', 'scan 12-3456789.pdf', 'Statement account 123456789012.pdf', 'acct_00123456.pdf'])('%s: the number is left out, the row stays', async (name) => {
    const f = only(5)
    f.leases[0].source_name = name
    const p = await preview(f)
    expect(p.refused).toEqual([])
    expect(lease(p, 5).sources[0].name).toBe('[number left out]')
  })
  it('a confidential name in one still stops the load', async () => {
    const f = only(5)
    f.leases[0].source_uri = 'https://example.com/zzyzx_quarry/lease.pdf'
    expect((await preview(f)).blocking).toHaveLength(1)
  })
})

describe('one paper listed under each property on its own row', () => {
  it.each([['loans', 'loan', 'First Example'], ['insurance', 'policy', 'Example Mutual'], ['property_tax', 'tax_bill', 'property tax']] as const)('%s: the second is asked about, so its amount is not counted twice', async (file, kind, title) => {
    const f = only(0, 6)
    const one = { ...paperFiles()[file][0], company: '' }
    f[file] = [one, { ...one, property: PROPERTIES[1].paper }]
    const p = await preview(f)
    const both = p.records.filter((r) => r.kind === kind && r.title.includes(title))
    expect(both.map((r) => [r.loads, r.ask])).toEqual([[true, false], [false, true]])
    await load(f, { [both[1].key]: { load: true } })
    expect((await preview(f)).writes).toBe(0)
  })
})

describe('rent steps out of order in the file', () => {
  it('a lease already over keeps the last rent, not the last row', async () => {
    const f = only(100)
    f.leases[0].base_rent_monthly = ''
    f.rent_steps = [{ lease_key: leaseKey(100), from: monthStart(-12), to: '', base_rent_monthly: '2200.00' }, { lease_key: leaseKey(100), from: LEASES[100].start, to: monthEnd(-13), base_rent_monthly: '2000.00' }]
    await load(f)
    expect(await rows('SELECT base_rent_monthly::text r FROM leases WHERE base_rent_monthly IN (2000, 2200)')).toEqual([{ r: '2200' }])
  })
})

describe('the far date behind a month-to-month lease', () => {
  it('is never written into a spreadsheet as if it were an end date', async () => {
    const { endText } = await import('../../server/lib/open-end')
    expect([endText('2099-12-31'), endText('2027-01-31'), endText(null)]).toEqual(['month to month', '2027-01-31', ''])
    for (const p of ['src/pages/reports/RentRoll.tsx', 'src/pages/leases/LeasesList.tsx', 'src/pages/renewals/RenewalsPipeline.tsx']) expect([p, readFileSync(p, 'utf8')]).toEqual([p, expect.stringMatching(/csv: \(r: \w+\) => endText\(r\.(?:end_date|expiration_date)\)/)])
  })
  it('is not offered to Extend lease, which says what to do instead', async () => {
    const f = only(5)
    Object.assign(f.leases[0], { end: '', status: 'month_to_month' })
    await load(f)
    const [{ id }] = await rows<{ id: string }>(`SELECT id FROM leases WHERE end_date = '2099-12-31'`)
    const r = await sb.request(`/api/leases/${id}/extension/preview`, { body: { expected_end_date: '2099-12-31', new_end_date: monthEnd(12), rent_steps: [{ effective_start: monthStart(1), base_rent_monthly: 2000 }] } })
    expect([r.status, await r.json()]).toEqual([409, { error: expect.stringMatching(/^This lease is month to month/) }])
  })
})

describe('a month-to-month lease given an end date on its page', () => {
  it('is tracked for renewal at that date from then on', async () => {
    const f = only(5)
    Object.assign(f.leases[0], { end: '', status: 'month_to_month' })
    await load(f)
    const [{ id }] = await rows<{ id: string }>(`SELECT id FROM leases WHERE end_date = '2099-12-31'`)
    expect((await sb.request(`/api/leases/${id}`, { method: 'PUT', body: { end_date: monthEnd(2) } })).status).toBe(200)
    expect(await rows(`SELECT expiration_date::text e, status FROM renewals WHERE lease_id = '${id}'`)).toEqual([{ e: monthEnd(2), status: 'tracking' }])
  })
})

describe('a unit loaded as 0 SF', () => {
  it('cannot settle a tenant’s common costs at a share of nothing, which would credit back every estimate', async () => {
    const f = only(5)
    await sb.pg.exec(`DELETE FROM units WHERE id = '${uid(3, 5)}'; UPDATE properties SET cam_denominator_rsf = 30000 WHERE id = '${uid(2, 0)}'`)
    f.units[0].sf = ''
    f.leases[0].pro_rata_pct = ''
    await load(f)
    const [{ id }] = await rows<{ id: string }>(`SELECT l.id FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.sf = 0`)
    const year = Number(monthStart(0).slice(0, 4))
    await sb.pg.exec(`INSERT INTO charges (lease_id, charge_date, due_date, period_start, period_end, type, amount, description, source, idempotency_key) SELECT '${id}', d, d, d, (d + interval '1 month - 1 day')::date, 'cam_estimate', 300, 'CAM', 'manual', 'k' || d FROM generate_series('${year}-01-01'::date, '${year}-12-01'::date, '1 month') g, LATERAL (SELECT g::date d) x;
      INSERT INTO expenses (property_id, expense_date, category, amount, recoverable) VALUES ('${uid(2, 0)}', '${year}-03-01', 'taxes', 20000, true)`)
    const r = await sb.request('/api/cam/calculate', { body: { lease_id: id, reconciliation_year: year } })
    expect([r.status, JSON.stringify(await r.json())]).toEqual([422, expect.stringMatching(/0 SF/)])
    // The others on the property are not held up by it.
    const pool = await sb.request(`/api/cam/pool?property_id=${uid(2, 0)}&year=${year}`)
    expect(pool.status).toBe(200)
  })
})
