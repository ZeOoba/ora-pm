// A second reading of the attack fixes: answers in words over a blank figure, units named by another word, questions
// asked again in other words, one paper under two properties, dates in paper names, and roofs or signs of 0 SF. Invented data.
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
const confirmAll = async () => { for (const q of await rows<{ id: string }>('SELECT id FROM record_questions WHERE confirmed_at IS NULL')) expect((await sb.request(`/api/company-data/questions/${q.id}/confirm`, { body: {} })).status).toBe(200) }

describe('an answer in words', () => {
  it.each(['the newer one', 'not clear', ''])('over a blank charge that two papers give differently waits, instead of billing nothing (%s)', async (value_used) => {
    const f = only(5)
    f.leases[0].cam_monthly = ''
    f.conflicts = [conflict(5, { field: 'cam_monthly', value_a: '300.00', value_b: '400.00', value_used })]
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ loads: false, ask: true, disputes: [{ column: 'cam_monthly', picked: null }] })
    expect(lease(await preview(f, { [lease(p, 5).key]: { picks: { cam_monthly: 1 } } }), 5)).toMatchObject({ loads: true, bill: { after: (LEASES[5].rent + 400) * 100 } })
  })
  it.each(['none', 'None: it is part of the rent', 'not billed', '0.00', 'no charge'])('that means nothing is charged (%s) does not wait', async (value_used) => {
    const f = only(5)
    f.leases[0].cam_monthly = ''
    f.conflicts = [conflict(5, { field: 'cam_monthly', value_a: '300.00', value_b: '400.00', value_used })]
    expect(lease(await preview(f), 5)).toMatchObject({ loads: true, bill: { after: LEASES[5].rent * 100 } })
  })
  it('beside a figure on the row uses the row and repeats the words', async () => {
    const f = only(5)
    f.leases[0].base_rent_monthly = '1685.00'
    f.conflicts = [conflict(5, { value_used: 'the newer one' })]
    const r = lease(await preview(f), 5)
    expect(r).toMatchObject({ loads: true, bill: { after: 168500 + LEASES[5].cam * 100 } })
    expect(r.notes.join(' ')).toMatch(/the newer one.*1685\.00/)
  })
})

describe('a disagreement that names only a unit', () => {
  it('called by the other word is not put on the lease of the bay with that number', async () => {
    const f = only(4, 5)
    f.units[0].unit = 'Bay 1'; f.leases[0].unit = 'Bay 1'
    f.units[1].unit = 'Suite 1'; f.leases = [f.leases[0]]
    f.conflicts = [conflict(4, { record: 'Rent of the suite', property: PROPERTIES[0].paper, unit: 'Suite 1', value_used: '1700.00', owner_must_answer: 'yes', question: 'Which?' })]
    const p = await preview(f)
    expect(lease(p, 4).settled).toEqual([])
    expect(find(p, 'unit', 'Suite 1').settled).toMatchObject([{ question: 'Which?' }])
  })
  it.each([['settled', {}], ['not settled', { owner_must_answer: undefined }]])('with two leases, %s: both leases say so', async (_, over) => {
    const f = only(5)
    f.leases[0].end = monthEnd(3)
    f.tenants.push({ ...f.tenants[0], tenant: 'Next Door Pottery', email: '' })
    f.leases.push({ ...f.leases[0], lease_key: 'later', tenant: 'Next Door Pottery', start: monthStart(4), end: monthEnd(30), base_rent_monthly: '2000.00' })
    const c = { ...conflict(5, { record: 'Rent of the suite', property: PROPERTIES[0].paper, unit: '106', value_a: '2000.00', value_b: '2100.00', value_used: '2000.00' }), ...over }
    if (c.owner_must_answer === undefined) delete (c as Record<string, unknown>).owner_must_answer
    f.conflicts = [c]
    const p = await preview(f)
    for (const r of [lease(p, 5), find(p, 'lease', 'Next Door Pottery')]) expect(r.notes.join(' ')).toMatch(/2 leases.*2000\.00.*2100\.00/)
  })
})

describe('a question already confirmed', () => {
  const asked = (over: Record<string, string> = {}) => conflict(5, { value_a: '1685.00', value_b: '1700.00', value_used: '1700.00', owner_must_answer: 'yes', question: 'Did the rent go up?', ...over })
  it.each([['the question', { question: 'Has the monthly rent gone up?' }], ['the field', { field: 'monthly rent' }], ['the figures', { value_a: '$1,685', value_b: '1,700.00' }], ['the order', { value_a: '1700.00', source_a: 'Rent roll', value_b: '1685.00', source_b: 'Lease' }]])('is not asked again when a later list words %s differently', async (_, over) => {
    const f = only(5)
    f.conflicts = [asked()]
    await load(f)
    await confirmAll()
    f.conflicts = [asked(over)]
    expect((await preview(f)).writes).toBe(0)
  })
  it('does not hide another figure that has the same digits', async () => {
    const f = only(5)
    f.conflicts = [asked({ field: 'deposit', value_a: '1500.00', value_b: '1600.00', value_used: '1500.00' })]
    await load(f)
    await confirmAll()
    f.conflicts = [asked({ field: 'deposit', value_a: '150000', value_b: '160000', value_used: '150000' })]
    expect((await preview(f)).writes).toBe(1)
  })
  it('does not hide another question about something the app has no column for', async () => {
    const f = only(5)
    const open = (question: string) => asked({ field: 'other', value_a: '', value_b: '', value_used: 'as is', question })
    f.conflicts = [open('Who pays for water?'), open('Is Pat still the guarantor?')]
    await load(f)
    expect(await rows('SELECT question FROM record_questions ORDER BY 1')).toEqual([{ question: 'Is Pat still the guarantor?' }, { question: 'Who pays for water?' }])
    await confirmAll()
    f.conflicts = [open('Is the sign theirs?')]
    expect((await preview(f)).writes).toBe(1)
  })
})

describe('one paper listed under each property', () => {
  it.each([
    ['loans', 'loan', 'First Example', { start: '' }], ['loans', 'loan', 'First Example', { original_amount: '' }],
    ['insurance', 'policy', 'Example Mutual', { policy_last4: '' }], ['insurance', 'policy', 'Example Mutual', { starts: '' }],
  ] as const)('%s with %o left out: the second is still asked about', async (file, kind, title, blank) => {
    const f = only(0, 6)
    const one = { ...paperFiles()[file][0], company: '', ...blank }
    f[file] = [one, { ...one, property: PROPERTIES[1].paper }]
    const p = await preview(f)
    expect(p.records.filter((r) => r.kind === kind && r.title.includes(title)).map((r) => [r.loads, r.ask])).toEqual([[true, false], [false, true]])
  })
  it('two loans, two policies and two tax bills that only look alike load without a question', async () => {
    const f = only(0, 6)
    const [l, i, t] = [paperFiles().loans[0], paperFiles().insurance[0], paperFiles().property_tax[0]]
    f.loans = [l, { ...l, property: PROPERTIES[1].paper, company: '', original_amount: '750000.00' }]
    f.insurance = [i, { ...i, property: PROPERTIES[1].paper, company: '', policy_last4: '88CD' }]
    f.property_tax = [t, { ...t, property: PROPERTIES[1].paper, parcel: '01-123-001' }]
    const p = await preview(f)
    for (const kind of ['loan', 'policy', 'tax_bill']) expect(p.records.filter((r) => r.kind === kind).map((r) => r.loads)).toEqual([true, true])
  })
})

describe('the names of papers', () => {
  it.each(['Bank account statement 2025-12-31.pdf', 'Escrow_account_2025_12_31.pdf', 'Savings 12-31-2025.pdf', 'EIN letter 2019-05-01.pdf'])('%s: a date is not an account number', async (name) => {
    const f = only(5)
    f.leases[0].source_name = name
    expect(lease(await preview(f), 5).sources[0].name).toBe(name)
  })
  it.each(['W9%20SSN%20123456789.pdf', 'W9%20123%2045%206789.pdf', 'acct%5F00123456.pdf'])('a web address with %s: the number is left out', async (name) => {
    const f = only(5)
    f.leases[0].source_uri = `https://example.com/${name}`
    expect(lease(await preview(f), 5).sources[0].uri).toBe('[number left out]')
  })
  it.each(['zzyzx%20quarry', 'Zzyzx%2DQuarry', 'zzyzx%2520quarry'])('a confidential name written %s in a web address still stops the load', async (name) => {
    const f = only(5)
    f.leases[0].source_uri = `https://example.com/${name}/lease.pdf`
    expect((await preview(f)).blocking).toHaveLength(1)
  })
})

describe('common costs beside a lease of 0 SF', () => {
  const year = Number(monthStart(0).slice(0, 4))
  const setup = async (sql: string) => {
    await sb.pg.exec(`UPDATE properties SET cam_denominator_rsf = 30000 WHERE id = '${uid(2, 0)}'; UPDATE units SET sf = 0 WHERE id = '${uid(3, 1)}'; ${sql};
      INSERT INTO expenses (property_id, expense_date, category, amount, recoverable) VALUES ('${uid(2, 0)}', '${year}-03-01', 'taxes', 20000, true)`)
  }
  const calc = async (n: number) => { const r = await sb.request('/api/cam/calculate', { body: { lease_id: uid(5, n), reconciliation_year: year } }); return [r.status, JSON.stringify(await r.json())] as const }
  it('a roof or sign lease that pays no shared costs does not stop the other tenants, or show as a problem itself', async () => {
    await setup(`UPDATE leases SET cam_reconciled = false, cam_exclusion_reason = 'Roof lease: no shared costs' WHERE id = '${uid(5, 1)}'`)
    expect((await calc(0))[0]).toBe(200)
    const pool = await (await sb.request(`/api/cam/pool?property_id=${uid(2, 0)}&year=${year}`)).json() as { data: { leases: { lease_id: string; share_error: string | null }[] } }
    expect(pool.data.leases.find((l) => l.lease_id === uid(5, 1))!.share_error).toBeNull()
    expect(await calc(1)).toEqual([422, expect.stringMatching(/Roof lease/)])
  })
  it('a net lease of 0 SF is refused by itself, and the others settle', async () => {
    await setup('')
    expect(await calc(1)).toEqual([422, expect.stringMatching(/0 SF/)])
    expect((await calc(0))[0]).toBe(200)
  })
  it('a full gross lease of 0 SF settles: it owes nothing at any size', async () => {
    await setup(`UPDATE leases SET rent_type = 'gross', cam_estimate_monthly = 0 WHERE id = '${uid(5, 1)}'; DELETE FROM charges WHERE lease_id = '${uid(5, 1)}'`)
    expect((await calc(1))[0]).toBe(200)
  })
  it('a gross lease that pays over a base year is refused: a share of nothing would credit back every estimate', async () => {
    await setup(`UPDATE leases SET rent_type = 'gross', base_year = ${year - 1}, base_year_expense_amount = 5000 WHERE id = '${uid(5, 1)}'`)
    expect(await calc(1)).toEqual([422, expect.stringMatching(/0 SF/)])
  })
})
