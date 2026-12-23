// Shapes the first run on real papers held back, each made here with invented data: settled and open disagreements, long
// numbers in file names, dates given only as a year, rent steps that stop early, one policy over several properties,
// several email addresses in one cell, month-to-month tenants, and companies whose books' basis no paper states.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { IN_APP, LEASES, leaseKey, monthEnd, monthStart, NEXT, paperFiles, PROPERTIES, seedApp, tenantName, TODAY, uid, upload, type Files } from '../fixtures/company-data'
import { OPEN_END } from '../../server/lib/open-end'
import type { Preview } from '../../src/pages/company-data/company-data-helpers'
import type { PlanRecord } from '../../server/lib/company-data/plan'
import type { Decisions } from '../../server/lib/company-data/groups'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ CONFIDENTIAL_TERMS: 'zzyzx quarry' }) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); await seedApp(sb) })
afterEach(() => { vi.useRealTimers() })

const send = async (path: string, body: object) => { const r = await sb.request(`/api/company-data/${path}`, { body }); return { status: r.status, body: await r.json() as { data: Preview; error?: string } } }
const preview = async (files: Files, decisions: Decisions = {}) => { const r = await send('preview', { files: upload(files), decisions }); expect(r.body.error).toBeUndefined(); return r.body.data }
const load = async (files: Files, decisions: Decisions = {}) => { const p = await preview(files, decisions); const r = await send('load', { files: upload(files), decisions, plan_hash: p.plan_hash }); expect([r.status, r.body.error]).toEqual([200, undefined]); return r.body.data }
const rows = async <T = Record<string, unknown>>(sql: string) => (await sb.pg.query<T>(sql)).rows
const find = (p: Preview, kind: string, title: string) => { const r = p.records.find((x) => x.kind === kind && x.title.includes(title)); if (!r) throw new Error(`no ${kind} ${title}`); return r }
const field = (r: PlanRecord, f: string) => r.fields.find((x) => x.field === f)!
const lease = (p: Preview, n: number) => find(p, 'lease', tenantName(n))
const billed = async (month: string, on = month) => {
  vi.useFakeTimers({ now: new Date(`${on}T16:00:00Z`), toFake: ['Date'] })
  const r = await sb.request(`/api/cron/monthly-billing?year=${month.slice(0, 4)}&month=${Number(month.slice(5, 7))}&dryRun=1`, { method: 'POST', admin: null, headers: { Authorization: `Bearer ${sb.env.CRON_SECRET}` } })
  vi.useRealTimers()
  const b = await r.json() as { leases: { lease_id: string; charges: { amount: number }[] }[] }
  return new Map(b.leases.map((l) => [l.lease_id, l.charges.reduce((n, c) => n + Math.round(c.amount * 100), 0)]))
}
const leaseId = async (n: number) => (await rows<{ id: string }>(`SELECT l.id FROM leases l JOIN tenants t ON t.id = l.tenant_id WHERE upper(t.name) LIKE '${tenantName(n).toUpperCase()}%'`))[0].id
const only = (...keep: number[]): Files => {
  const f = paperFiles()
  const props = new Set(keep.map((n) => PROPERTIES[LEASES[n].property].paper))
  return { ...f, companies: [], properties: f.properties.filter((p) => props.has(p.property as string)), units: f.units.filter((_, i) => keep.includes(i)), tenants: f.tenants.filter((_, i) => keep.includes(i)), leases: f.leases.filter((_, i) => keep.includes(i)), vendors: [], loans: [], insurance: [], property_tax: [] }
}
const due = (n: number) => (LEASES[n].rent + LEASES[n].cam) * 100
/** A row of the combined conflicts file. */
const conflict = (over: Record<string, string>) => ({
  rank: '1', record: leaseKey(5), field: 'base_rent_monthly', value_a: '1685.00', source_a: 'Lease 20240012345678.pdf', value_b: '1700.00', source_b: 'Rent roll', note: '', value_used: '1685.00', why_used: 'The signed lease wins', changes: 'monthly rent', money_at_stake: '180.00',
  key_date: '', owner_must_answer: 'no', question: '', property: PROPERTIES[0].paper, unit: '106', tenant: `${tenantName(5)}, LLC`, also_listed_by: '', id: 'C-1', source_uri: '', source_name: '', source_place: '', quote: '', confidence: 'high', ...over,
})

describe('papers that disagree', () => {
  it('settled: loads the lease row’s value, shows both and why, and asks nothing', async () => {
    const f = only(5)
    f.conflicts = [conflict({})]
    const p = await preview(f)
    expect(p.notes.join(' ')).not.toMatch(/no.* holds the column|was not read/)
    expect(lease(p, 5)).toMatchObject({ loads: true, ask: false, disputes: [], problems: [], bill: { before: 0, after: due(5) },
      settled: [{ label: 'monthly rent', used: '1685.00', why: 'The signed lease wins', question: null, values: [{ text: '1685.00', from: 'Lease 20240012345678.pdf' }, { text: '1700.00', from: 'Rent roll' }] }] })
    await load(f)
    expect(await rows('SELECT count(*)::int n FROM record_questions')).toEqual([{ n: 0 }])
  })

  it('for the owner: loads the value used, marked unconfirmed on the record until someone confirms it', async () => {
    const f = only(5)
    f.conflicts = [conflict({ owner_must_answer: 'yes', value_used: '1700.00', question: 'Is the rent 1,685 or 1,700?' })]
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ loads: true, ask: false, bill: { before: 0, after: 170000 + LEASES[5].cam * 100 }, settled: [{ used: '1700.00', question: 'Is the rent 1,685 or 1,700?', state: 'open' }] })
    await load(f)
    const id = await leaseId(5)
    const open = async () => (await (await sb.request('/api/company-data/questions')).json() as { data: { id: string; question: string; value_used: string; record_table: string; record_id: string; label: string }[] }).data
    expect(await open()).toMatchObject([{ record_table: 'leases', record_id: id, field: 'base_rent_monthly', question: 'Is the rent 1,685 or 1,700?', value_used: '1700.00' }])
    expect((await preview(f)).writes).toBe(0)
    const [q] = await open()
    expect((await sb.request(`/api/company-data/questions/${q.id}/confirm`, { body: { answer: 'Yes, 1,700' } })).status).toBe(200)
    expect(await open()).toEqual([])
    expect((await sb.request(`/api/company-data/questions/${q.id}/confirm`, { body: {} })).status).toBe(409)
    // The same files do not ask again.
    expect((await preview(f)).writes).toBe(0)
    expect(await rows('SELECT confirmed_by, answer FROM record_questions')).toEqual([{ confirmed_by: 'admin@example.com', answer: 'Yes, 1,700' }])
    // The question itself cannot be rewritten or removed.
    expect((await sb.client.from('record_questions').update({ question: 'x' }).eq('id', q.id)).error?.message).toMatch(/permission denied/)
    expect((await sb.client.from('record_questions').delete().eq('id', q.id)).error?.message).toMatch(/permission denied/)
  })

  it('an answer given in the preview settles it there', async () => {
    const f = only(5)
    f.conflicts = [conflict({ owner_must_answer: 'yes', value_used: '1700.00', question: 'Which?' })]
    const d: Decisions = { [lease(await preview(f), 5).key]: { picks: { base_rent_monthly: 0 } } }
    expect(lease(await preview(f, d), 5).bill).toMatchObject({ after: due(5) })
    await load(f, d)
    expect(await rows('SELECT value_used, confirmed_by FROM record_questions')).toEqual([{ value_used: '1685.00', confirmed_by: 'admin@example.com' }])
  })

  it('a lease the app has keeps its rent, carries the question, and shows the change if accepted', async () => {
    const f = only(0)
    f.conflicts = [conflict({ record: leaseKey(0), unit: '101', tenant: `${tenantName(0)}, LLC`, owner_must_answer: 'YES', value_a: '1500.00', value_b: '1900.00', value_used: '1900.00', question: 'Did rent go up?' })]
    const p = await preview(f)
    expect(lease(p, 0)).toMatchObject({ bill: { before: 180000, after: 180000 }, settled: [{ question: 'Did rent go up?' }] })
    expect(field(lease(p, 0), 'rent')).toMatchObject({ status: 'different', use: 'keep', blocked: null })
    expect(lease(await preview(f, { [lease(p, 0).key]: { fields: { rent: 'file' } } }), 0).bill).toMatchObject({ before: 180000, after: 220000 })
    await load(f)
    expect((await billed(NEXT)).get(uid(5, 0))).toBe(180000)
    expect(await rows('SELECT record_id FROM record_questions')).toEqual([{ record_id: uid(5, 0) }])
  })

  it('a value used that is words, or a record named another way, still finds its lease', async () => {
    const f = only(5)
    f.conflicts = [conflict({ record: 'Rent for suite 106', field: 'monthly rent', owner_must_answer: 'yes', value_used: 'the lease figure', question: 'Which?' })]
    expect(lease(await preview(f), 5)).toMatchObject({ loads: true, bill: { after: due(5) }, settled: [{ label: 'monthly rent', question: 'Which?' }] })
    expect((await preview(f)).loose_conflicts).toEqual([])
  })

  it('two rows for one lease settle on the value used', async () => {
    const f = only(5)
    f.leases.push({ ...f.leases[0], base_rent_monthly: '1700.00', source_name: 'Rent roll' })
    f.conflicts = [conflict({ value_used: '1700.00' })]
    expect(lease(await preview(f), 5)).toMatchObject({ loads: true, disputes: [], bill: { after: 170000 + LEASES[5].cam * 100 } })
  })
})

describe('long numbers in the names of papers', () => {
  it('are allowed in the source and never in the data; a quote that has one is dropped, not the row', async () => {
    const f = only(5)
    Object.assign(f.leases[0], { source_name: 'Lease 20240012345678.pdf', source_uri: 'https://example.com/d/123456789', source_place: 'Doc 123456789012', quote: 'pay to account 123456789012' })
    const p = await preview(f)
    expect(p.refused).toEqual([])
    expect(lease(p, 5)).toMatchObject({ loads: true, sources: [{ name: 'Lease 20240012345678.pdf', quote: null }], notes: expect.arrayContaining([expect.stringMatching(/quote.*left out/i)]) })
    expect(JSON.stringify(p)).not.toContain('account 123456789012')
    Object.assign(f.leases[0], { source_name: 'EIN letter 12-3456789.pdf', source_uri: '', source_place: '' })
    expect(JSON.stringify(await preview(f))).not.toContain('3456789')
    f.vendors = [{ vendor: 'Example Paving', address: '123456789' }]
    expect((await preview(f)).refused).toHaveLength(1)
  })
  it('a conflict row is never lost to the check', async () => {
    const f = only(5)
    f.conflicts = [conflict({ owner_must_answer: 'yes', note: 'See account 123456789012', question: 'Which?' })]
    const p = await preview(f)
    expect(p.refused).toEqual([])
    expect(lease(p, 5).settled).toHaveLength(1)
    expect(JSON.stringify(p)).not.toContain('123456789012')
  })
})

describe('dates given only as a year or a month', () => {
  it('stay as words on the lease, and hold nothing back', async () => {
    const f = only(5)
    f.leases[0].signed_on = '2019'
    f.properties[0].bought_on = '2018-06'
    f.loans = [{ ...paperFiles().loans[0], company: '', start: '2020' }]
    const p = await preview(f)
    expect([lease(p, 5).loads, find(p, 'loan', 'First').loads, find(p, 'property', 'Alder').status]).toEqual([true, true, 'different'])
    await load(f)
    expect(await rows(`SELECT summary FROM lease_provisions WHERE summary LIKE '%signed%'`)).toEqual([{ summary: 'Lease signed 2019' }])
    expect(await rows('SELECT start_date, notes FROM property_loans')).toEqual([{ start_date: null, notes: expect.stringContaining('2020') }])
    expect((await preview(f)).writes).toBe(0)
  })
  it('but a lease cannot start on one', async () => {
    const f = only(5)
    f.leases[0].start = '2024'
    expect(lease(await preview(f), 5)).toMatchObject({ status: 'refused' })
  })
  it('an amendment with no full date is kept as a note on the lease, out of the tenant portal', async () => {
    const f = only(5)
    f.amendments = [{ lease_key: leaseKey(5), number: '2', signed_on: '2021-03', what_changed: 'Added a dock' }, { lease_key: leaseKey(5), number: '3', signed_on: '', what_changed: 'Rent changed' }]
    await load(f)
    expect(await rows('SELECT count(*)::int n FROM lease_amendments')).toEqual([{ n: 0 }])
    expect(await rows(`SELECT summary FROM lease_provisions WHERE summary LIKE 'Amendment%' ORDER BY 1`)).toEqual([{ summary: 'Amendment 2, signed 2021-03: Added a dock' }, { summary: 'Amendment 3, signing date not found: Rent changed' }])
    expect((await preview(f)).writes).toBe(0)
  })
})

describe('rent steps that stop early', () => {
  it('load, with the last one carrying on and a warning', async () => {
    const f = only(5)
    f.rent_steps = [{ lease_key: leaseKey(5), from: LEASES[5].start, to: monthEnd(2), base_rent_monthly: '1685.00' }, { lease_key: leaseKey(5), from: monthStart(3), to: monthEnd(5), base_rent_monthly: '1800.00' }]
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ loads: true, warnings: [expect.stringMatching(/1,800\.00/)] })
    await load(f)
    expect((await billed(monthStart(9))).get(await leaseId(5))).toBe(180000 + LEASES[5].cam * 100)
  })
})

describe('one paper over several properties', () => {
  const three = PROPERTIES.slice(0, 3).map((p) => p.paper).join('; ')
  it('a policy is one record on each, its premium held once', async () => {
    const f = only(0, 6, 12)
    f.insurance = [{ ...paperFiles().insurance[0], company: '', property: three }]
    f.property_tax = [{ ...paperFiles().property_tax[0], property: `${PROPERTIES[0].paper};${PROPERTIES[1].paper}` }]
    expect(find(await preview(f), 'policy', 'Example Mutual').notes.join(' ')).toMatch(/3 properties.*once/i)
    await load(f)
    expect(await rows('SELECT count(*)::int n, sum(premium_cents)::int s FROM property_insurance_policies')).toEqual([{ n: 1, s: 1200000 }])
    for (const i of [0, 1, 2]) {
      const { data } = await (await sb.request(`/api/property-records/${uid(2, i)}`)).json() as { data: { policies: { covers: string[] }[]; tax_bills: { covers: string[] }[] } }
      expect(data.policies).toMatchObject([{ covers: PROPERTIES.slice(0, 3).map((p) => p.app) }])
      expect(data.tax_bills).toHaveLength(i < 2 ? 1 : 0)
    }
    expect(await rows(`SELECT date_type, property_name FROM critical_dates WHERE date_type IN ('policy_expiration', 'property_tax_due') ORDER BY 1`)).toEqual([
      { date_type: 'policy_expiration', property_name: PROPERTIES.slice(0, 3).map((p) => p.app).join('; ') }, { date_type: 'property_tax_due', property_name: PROPERTIES.slice(0, 2).map((p) => p.app).join('; ') }])
    expect((await preview(f)).writes).toBe(0)
    // The same policy listed again under one of them is asked about, not added.
    f.insurance.push({ ...f.insurance[0], property: PROPERTIES[0].paper })
    expect((await preview(f)).writes).toBe(0)
  })
  it('waits when one of them is not known', async () => {
    const f = only(0)
    f.insurance = [{ ...paperFiles().insurance[0], company: '', property: `${PROPERTIES[0].paper}; 9 Nowhere Rd` }]
    expect(find(await preview(f), 'policy', 'Example Mutual')).toMatchObject({ status: 'refused', problems: [expect.stringContaining('9 Nowhere Rd')] })
  })
})

describe('several email addresses', () => {
  it('the first is used, the rest go to the notes', async () => {
    const f = only(0, 5)
    for (const t of f.tenants) t.email = 'first@example.com; second@example.com, Third <third@example.com>'
    const p = await preview(f)
    const old = find(p, 'tenant', tenantName(0))
    expect(find(p, 'tenant', tenantName(5))).toMatchObject({ loads: true, notes: expect.arrayContaining([expect.stringMatching(/first address/)]) })
    const d: Decisions = { [old.key]: { fields: { contact_email: 'file', other_emails: 'file' } } }
    await load(f, d)
    expect(await rows(`SELECT contact_email e, notes n FROM tenants WHERE contact_email IS NOT NULL`)).toEqual(Array(2).fill({ e: 'first@example.com', n: 'Other emails: second@example.com, third@example.com' }))
    expect((await preview(f)).writes).toBe(0)
    expect(field(find(await preview(f), 'tenant', tenantName(0)), 'other_emails').status).toBe('same')
  })
})

describe('month to month', () => {
  const mtm = (n: number, over: Record<string, string> = {}) => { const f = only(n); Object.assign(f.leases[0], { end: '', status: 'month_to_month', ...over }); return f }
  it('a new one loads without an end date, bills on, and raises no expiry', async () => {
    const f = mtm(5)
    expect(lease(await preview(f), 5)).toMatchObject({ loads: true, bill: { before: 0, after: due(5), this_month: null } })
    await load(f)
    const id = await leaseId(5)
    expect(await rows(`SELECT end_date::text e, status FROM leases WHERE id = '${id}'`)).toEqual([{ e: OPEN_END, status: 'active' }])
    for (const m of [1, 12, 60]) expect((await billed(monthStart(m))).get(id)).toBe(due(5))
    for (const m of [0, -1]) expect((await billed(monthStart(m), TODAY)).get(id) ?? 0).toBe(0)
    expect(await rows(`SELECT count(*)::int n FROM critical_dates WHERE lease_id = '${id}'`)).toEqual([{ n: 0 }])
    expect(await rows(`SELECT count(*)::int n FROM renewals WHERE lease_id = '${id}'`)).toEqual([{ n: 0 }])
    expect((await preview(f)).writes).toBe(0)
  })
  it('past its signed end: the end is remembered, and one the app has stopped billing starts again only if accepted', async () => {
    const f = mtm(10, { end: LEASES[10].end })
    const p = await preview(f)
    expect(field(lease(p, 10), 'end_date')).toMatchObject({ file: 'Month to month', use: 'keep' })
    expect(lease(p, 10).bill).toMatchObject({ before: 0, after: 0 })
    const d: Decisions = { [lease(p, 10).key]: { fields: { end_date: 'file' } } }
    expect(lease(await preview(f, d), 10).bill).toMatchObject({ before: 0, after: due(10), this_month: null })
    await load(f, d)
    expect((await billed(NEXT)).get(uid(5, 10))).toBe(due(10))
    for (const m of [0, -1]) expect((await billed(monthStart(m), TODAY)).get(uid(5, 10)) ?? 0).toBe(0)
    expect(await rows(`SELECT count(*)::int n FROM critical_dates WHERE lease_id = '${uid(5, 10)}'`)).toEqual([{ n: 0 }])
    expect(await rows(`SELECT summary FROM lease_provisions WHERE category = 'holdover'`)).toEqual([{ summary: expect.stringMatching(/^Month to month\. The signed term ended /) }])
    expect((await preview(f)).writes).toBe(0)
  })
  it('a holdover is not assumed to be one, but a person can say it is', async () => {
    const f = only(100)
    const p = await preview(f)
    const r = lease(p, 100)
    expect(r).toMatchObject({ loads: true, ask: false, bill: { after: 0 }, disputes: [] })
    expect(r.choices).toMatchObject([{ column: 'term', picked: 1 }])
    expect(lease(await preview(f, { [find(p, 'lease', tenantName(100)).key]: { picks: { term: 0 } } }), 100).bill).toMatchObject({ after: due(100) })
  })
  it('a holdover loaded as ended can be extended on its own page', async () => {
    await load(only(100))
    const id = await leaseId(100)
    const r = await sb.request(`/api/leases/${id}/extension/preview`, { body: { expected_end_date: LEASES[100].end, new_end_date: monthEnd(12), rent_steps: [{ effective_start: monthStart(-2), base_rent_monthly: 2000 }] } })
    expect([r.status, await r.json()]).toMatchObject([200, { data: { next_month: { total: 2000 + LEASES[100].cam } } }])
  })
  it('no end date and nothing saying month to month is asked', async () => {
    const f = mtm(5, { status: 'active' })
    const p = await preview(f)
    expect(lease(p, 5)).toMatchObject({ loads: false, ask: true, problems: [expect.stringMatching(/no end date/i)] })
    expect(lease(await preview(f, { [lease(p, 5).key]: { picks: { term: 0 } } }), 5)).toMatchObject({ loads: true, bill: { after: due(5) } })
  })
  it('giving it an end date later makes it an ordinary lease', async () => {
    await load(mtm(5))
    const id = await leaseId(5)
    expect((await sb.request(`/api/leases/${id}`, { method: 'PUT', body: { end_date: monthEnd(2) } })).status).toBe(200)
    expect((await billed(monthStart(2))).get(id)).toBe(due(5))
    expect((await billed(monthStart(3))).get(id) ?? 0).toBe(0)
    expect(await rows(`SELECT date_type FROM critical_dates WHERE lease_id = '${id}'`)).toEqual([{ date_type: 'lease_expiration' }])
  })
})

describe('companies whose basis no paper states', () => {
  it('are asked, one by one or all at once, and never guessed', async () => {
    const f = { ...paperFiles(), units: [], tenants: [], leases: [], vendors: [], loans: [], insurance: [], property_tax: [] } as Files
    for (const c of f.companies) c.basis = ''
    const p = await preview(f)
    const asked = p.records.filter((r) => r.kind === 'company' && r.needs_basis)
    expect(asked).toHaveLength(15)
    expect(asked.every((r) => !r.loads && r.ask)).toBe(true)
    // Nothing else waits for them.
    expect(p.records.filter((r) => r.kind === 'property' && r.status === 'new').every((r) => r.loads)).toBe(true)
    const d: Decisions = { 'company:*': { basis: 'accrual' }, [asked[0].key]: { basis: 'cash' } }
    await load(f, d)
    expect(await rows(`SELECT accounting_basis b, count(*)::int n FROM gl_entities WHERE created_at > now() - interval '1 hour' AND id::text NOT LIKE '00000001%' GROUP BY 1 ORDER BY 1`)).toEqual([{ b: 'accrual', n: 14 }, { b: 'cash', n: 1 }])
    // The five the app has keep theirs.
    expect(await rows(`SELECT DISTINCT accounting_basis b FROM gl_entities WHERE id::text LIKE '00000001%'`)).toEqual([{ b: 'cash' }])
  })
})

describe('Bay 1 and Suite 1', () => {
  it('beside each other in the files are two units', async () => {
    const f = only(5)
    f.units = [{ ...f.units[0], unit: 'Bay 106', sf: 900 }, { ...f.units[0], unit: 'Suite 106', status: 'vacant' }]
    f.leases[0].unit = 'Bay 106'
    const p = await preview(f)
    expect(find(p, 'unit', 'Suite 106')).toMatchObject({ answer: uid(3, 5) })
    const bay = find(p, 'unit', 'Bay 106')
    expect(bay).toMatchObject({ status: 'cannot_match', can_be_new: true })
    const d: Decisions = { [bay.key]: { as: 'new' } }
    expect(lease(await preview(f, d), 5)).toMatchObject({ loads: true, bill: { after: due(5) } })
    await load(f, d)
    expect((await preview(f)).writes).toBe(0)
    expect((await preview(f)).counts.cannot_match).toBe(0)
  })
  it('one in the files and one in the app are asked about', async () => {
    const f = only(5)
    f.units[0].unit = 'Bay 106'
    f.leases[0].unit = 'Bay 106'
    const p = await preview(f)
    expect(find(p, 'unit', 'Bay 106')).toMatchObject({ status: 'cannot_match', candidates: [{ id: uid(3, 5) }] })
    expect(lease(await preview(f, { [find(p, 'unit', 'Bay 106').key]: { as: uid(3, 5) } }), 5).loads).toBe(true)
  })
})

describe('whatever loads by itself or is accepted, no earlier month bills more', () => {
  const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  /** Twelve months back with the backfill switch, as a person could still run it; the day moves so the hourly limit does not. */
  const back = async () => {
    const out: Map<string, number>[] = []
    for (let m = 0; m >= -12; m--) {
      vi.useFakeTimers({ now: new Date(`${TODAY}T${m % 2 ? '15' : '17'}:${String(30 - m)}:00Z`), toFake: ['Date'] })
      const r = await sb.request(`/api/cron/monthly-billing?year=${monthStart(m).slice(0, 4)}&month=${Number(monthStart(m).slice(5, 7))}&dryRun=1&allow_backfill=1`, { method: 'POST', admin: null, headers: { Authorization: `Bearer ${sb.env.CRON_SECRET}` } })
      vi.useRealTimers()
      const b = await r.json() as { leases?: { lease_id: string; charges: { amount: number }[] }[] }
      if (!b.leases) throw new Error(JSON.stringify(b).slice(0, 200))
      out.push(new Map(b.leases.map((l) => [l.lease_id, l.charges.reduce((n, c) => n + Math.round(c.amount * 100), 0)])))
    }
    return out
  }
  it.each([11, 22, 33])('settled dates and rents, open questions, holdovers and month to month (seed %i)', async (seed) => {
    const r = rng(seed * 6151)
    const at = (n: number) => Math.floor(r() * n)
    const f = paperFiles()
    f.leases.forEach((l, i) => {
      const kind = at(8)
      const [start, end] = [monthStart(-14 + at(16)), monthEnd(-8 + at(30))]
      const yes = at(2) ? 'yes' : 'no'
      const row = (field: string, value: string) => f.conflicts.push(conflict({ id: `C-${i}-${field}`, record: leaseKey(i), property: '', unit: '', tenant: '', field, value_a: String(l[field]), value_b: value, value_used: at(3) ? value : String(l[field]), owner_must_answer: yes, question: yes === 'yes' ? 'Which?' : '' }))
      if (kind === 0) row('start', start)
      if (kind === 1 || kind === 2) row('end', end)
      if (kind === 3) row('base_rent_monthly', `${900 + at(3000)}.00`)
      if (kind === 4) Object.assign(l, { end: at(2) ? '' : monthEnd(-1 - at(10)), status: 'month_to_month' })
      if (kind === 5) Object.assign(l, { end: monthEnd(-1 - at(10)), status: 'holdover' })
      if (kind === 6) f.rent_steps.push({ lease_key: leaseKey(i), from: String(l.start), to: monthEnd(at(12) - 3), base_rent_monthly: String(l.base_rent_monthly) }, { lease_key: leaseKey(i), from: monthStart(1 + at(3)), to: monthEnd(5 + at(5)), base_rent_monthly: `${900 + at(3000)}.00` })
      if (kind === 7) Object.assign(l, { start, end })
    })
    // The app already has schedules that run past some leases' ends.
    for (const l of IN_APP.filter(() => at(4) === 0)) await sb.pg.exec(`INSERT INTO lease_rent_schedule (lease_id, effective_start, effective_end, base_rent_monthly, source) VALUES ('${uid(5, l.n)}', '${l.start}', '2099-12-31', ${l.rent}, 'manual')`)
    const p0 = await preview(f)
    const decisions: Decisions = Object.fromEntries(p0.records.filter((x) => x.kind === 'lease').map((x) => [x.key, {
      ...(at(3) === 0 ? { picks: { term: 0 } } : {}), fields: Object.fromEntries(x.fields.filter((y) => y.status === 'different' && !y.blocked && at(4)).map((y) => [y.field, 'file' as const])),
    }]))
    const p = await preview(f, decisions)
    // Enough of each kind for the comparison to mean something.
    const changed = p.records.filter((x) => x.kind === 'lease' && x.loads)
    expect([changed.filter((x) => x.answer).length > 20, changed.filter((x) => !x.answer).length > 30, changed.filter((x) => x.fields.some((y) => ['start_date', 'end_date'].includes(y.field) && y.use === 'file' && y.status === 'different')).length > 8]).toEqual([true, true, true])
    const was = await back()
    await load(f, decisions)
    const now = await back()
    now.forEach((month, i) => { for (const [id, cents] of month) expect([-i, id, cents <= (was[i].get(id) ?? 0)]).toEqual([-i, id, true]) })
    const next = await billed(NEXT)
    expect([...next.values()].reduce((a, b) => a + b, 0)).toBe(p.totals.after)
    const ids = new Map((await rows<{ id: string; name: string }>('SELECT l.id, t.name FROM leases l JOIN tenants t ON t.id = l.tenant_id')).map((x) => [x.name.toUpperCase().replace(', LLC', ''), x.id]))
    for (const x of p.records) if (x.kind === 'lease' && x.bill) expect([x.title, next.get(ids.get(x.title.toUpperCase().replace(', LLC', ''))!) ?? 0]).toEqual([x.title, x.bill.after])
    expect((await preview(f)).writes).toBe(0)
  }, 90_000)
})

it('none of this moved a bill nobody was shown', async () => {
  const before = await billed(NEXT)
  await load(paperFiles())
  const after = await billed(NEXT)
  for (const l of IN_APP) expect(after.get(uid(5, l.n)) ?? 0).toBe(before.get(uid(5, l.n)) ?? 0)
}, 60_000)

describe('a unit whose papers give no size', () => {
  it('a sign or a roof loads as 0 SF, says so, and is the same unit the next time', async () => {
    const f = only(LEASES.findIndex((l) => l.property >= 14)) // a property the app does not have yet
    f.units[0] = { ...f.units[0], sf: '' }
    expect(find(await preview(f), 'unit', '').warnings).toEqual([expect.stringMatching(/no square feet.*0 SF/)])
    await load(f)
    expect(await rows("SELECT count(*)::int n FROM units WHERE sf = 0")).toEqual([{ n: 1 }])
    expect((await preview(f)).writes).toBe(0)
  })
})
