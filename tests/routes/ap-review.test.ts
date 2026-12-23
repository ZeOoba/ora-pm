/// <reference types="node" />
// What the independent review of bills found, through the real app on every real migration.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())

type Json = Record<string, unknown>
const call = async (path: string, init: { method?: string; body?: unknown } = {}, want = 200) => {
  const res = await sb.request(`/api${path}`, init)
  const json = await res.json() as any // eslint-disable-line @typescript-eslint/no-explicit-any
  expect({ path, status: res.status, error: json.error }).toEqual({ path, status: want, error: want < 400 ? undefined : json.error })
  return json
}
const post = (path: string, body: unknown, want = 201) => call(path, { body }, want)

let s: { entity: string; bank: string; ap: string; repairs: string; vendor: string; property: string }
beforeEach(async () => {
  await sb.reset()
  const entity = (await post('/gl/entities', { name: 'Birch LLC', accounting_basis: 'accrual' })).data.id as string
  await sb.pg.query('UPDATE gl_entities SET ledger_start_date = $1 WHERE id = $2', ['2025-01-01', entity])
  const { data } = await sb.client.from('gl_accounts').insert([
    { entity_id: entity, qb_name: 'Checking', account_type: 'asset', qb_account_type: 'BANK' }, { entity_id: entity, qb_name: 'Accounts Payable', account_type: 'liability', qb_account_type: 'AP' },
    { entity_id: entity, qb_name: 'Repairs', account_type: 'expense', qb_account_type: 'EXP' }]).select()
  const acct = (n: string) => data!.find((a) => a.qb_name === n)!.id as string
  const property = (await sb.client.from('properties').insert({ name: 'Birch Court', address: '1 Sample Way', city: 'Sampleton', state: 'OH', gl_entity_id: entity, cam_denominator_rsf: 1000 }).select().single()).data!.id as string
  const vendor = (await post('/vendors', { name: 'Sample Roofing', tin_last4: '', tax_classification: 'individual' })).data.id as string
  s = { entity, property, vendor, bank: acct('Checking'), ap: acct('Accounts Payable'), repairs: acct('Repairs') }
  await call(`/ap/payable-accounts/${entity}`, { method: 'PUT', body: { account_id: s.ap } })
})
const billBody = (over: Json = {}, line: Json = {}) => ({
  entity_id: s.entity, vendor_id: s.vendor, bill_number: 'INV-1', bill_date: '2026-03-10', due_date: null,
  lines: [{ account_id: s.repairs, amount: '1000.00', property_id: s.property, category: 'maintenance', recoverable: true, tax_box: 'nec', ...line }], ...over,
})
const approved = async (over: Json = {}, line: Json = {}) => {
  const b = (await post('/ap/bills', billBody(over, line))).data
  await call(`/ap/bills/${b.id}/approve`, { body: { version: b.version, acknowledge_warnings: true } })
  return b.id as string
}
const pay = async (bill: string, amount: string, over: Json = {}) =>
  (await post('/ap/payments', { entity_id: s.entity, vendor_id: s.vendor, payment_date: '2026-04-15', method: 'ach', account_id: s.bank, amount, applications: [{ bill_id: bill, amount }], ...over })).data.id as string
const typed = (over: Json = {}) => ({ property_id: s.property, expense_date: '2026-03-15', category: 'maintenance', vendor: 'Sample Roofing', amount: 200, recoverable: true, ...over })
const cash = async (from: string, to: string) => {
  const q = `from=${from}&to=${to}`
  const [flow, activity, scoped] = [(await call(`/reports/financials?${q}`)), (await call(`/reports/cash-activity?${q}`)), (await call(`/reports/cash-activity?${q}&property_ids=${s.property}`))]
  expect(activity.totals.cash_out).toBe(flow.cash_flow.period.total_cash_out)
  expect(scoped.totals).toEqual(activity.totals)
  return { out: flow.cash_flow.period.total_cash_out as number, fytd: flow.cash_flow.fytd.total_cash_out as number, spent: flow.income_statement.period.total_operating_expense as number, rows: activity.data as Json[] }
}
const lease = async () => {
  const unit = (await sb.client.from('units').insert({ property_id: s.property, suite: '1', sf: 100 }).select().single()).data!
  const tenant = (await sb.client.from('tenants').insert({ name: 'Sample Tenant' }).select().single()).data!
  return (await sb.client.from('leases').insert({ unit_id: unit.id, tenant_id: tenant.id, status: 'active', start_date: '2024-01-01', end_date: '2027-12-31', base_rent_monthly: 10 }).select().single()).data!.id as string
}
const billed = (leaseId: string, year: number, total: number) => sb.pg.query(
  `INSERT INTO cam_reconciliations (lease_id, reconciliation_year, total_property_recoverable_expenses, tenant_pro_rata_share_pct, status, billed_date) VALUES ($1, $2, $3, 0.1, 'billed', CURRENT_DATE)`, [leaseId, year, total])

describe('expenses that come from a bill', () => {
  it('say so when someone tries to change or delete them', async () => {
    await approved()
    const row = (await sb.client.from('expenses').select('id').single()).data!
    const want = 'this expense comes from a bill; void or correct the bill instead'
    expect((await call(`/expenses/${row.id}`, { method: 'PUT', body: { amount: 5 } }, 422)).error).toBe(want)
    expect((await call(`/expenses/${row.id}`, { method: 'DELETE' }, 422)).error).toBe(want)
  })
  it('refuse the same invoice typed with other punctuation, and say why', async () => {
    await approved()
    expect((await post('/expenses', typed({ amount: 1000, invoice_ref: 'inv 1' }), 400)).error).toBe('this invoice is already here from Bills')
  })
})

describe('reports of cash paid', () => {
  it('count a bill when it is paid, and the income statement counts it when it is dated', async () => {
    const id = await approved({ bill_date: '2025-12-20' })
    await post('/expenses', typed())
    expect(await cash('2025-12-01', '2025-12-31')).toMatchObject({ out: 0, spent: 1000 })
    expect(await cash('2026-03-01', '2026-03-31')).toMatchObject({ out: 200, spent: 200 })
    await pay(id, '300.00', { payment_date: '2026-01-05' })
    const p = await pay(id, '700.00', { payment_date: '2026-04-15' })
    expect(await cash('2025-12-01', '2025-12-31')).toMatchObject({ out: 0, spent: 1000 })
    expect(await cash('2026-01-01', '2026-01-31')).toMatchObject({ out: 300, spent: 0, rows: [{ kind: 'cash_out', date: '2026-01-05', party: 'Sample Roofing', amount: -300 }] })
    expect(await cash('2026-04-01', '2026-04-30')).toMatchObject({ out: 700, fytd: 1200, spent: 0 })
    await call(`/ap/payments/${p}/void`, { body: { reason: 'lost check' } })
    expect(await cash('2026-04-01', '2026-04-30')).toMatchObject({ out: 0, fytd: 500 })
  })

  it('a credit used with no money moving is not cash; a refund is money back', async () => {
    const b = await approved({}, { amount: '100.00' })
    const cr = await approved({ kind: 'credit', bill_number: 'CM-1', bill_date: '2026-04-01' }, { amount: '150.00' })
    await post('/ap/payments', { entity_id: s.entity, vendor_id: s.vendor, payment_date: '2026-04-02', method: 'credit', amount: '0.00', applications: [{ bill_id: b, amount: '100.00' }, { bill_id: cr, amount: '100.00' }] })
    expect(await cash('2026-04-01', '2026-04-30')).toMatchObject({ out: 0, rows: [], spent: -150 })
    await pay(cr, '50.00', { payment_date: '2026-04-20', amount: '-50.00' })
    expect(await cash('2026-04-01', '2026-04-30')).toMatchObject({ out: -50 })
  })

  it('a bill from before the ledger start, typed under Expenses when it arose, counts once and when paid', async () => {
    await post('/expenses', typed({ expense_date: '2024-12-10', amount: 1000, invoice_ref: 'old 7' }))
    expect(await cash('2024-12-01', '2024-12-31')).toMatchObject({ out: 1000 })
    const id = await approved({ bill_number: 'OLD-7', bill_date: '2024-12-10', is_opening: true }, { amount: '400.00' })
    expect(await cash('2024-12-01', '2024-12-31')).toMatchObject({ out: 600, spent: 1000 })
    await pay(id, '400.00', { payment_date: '2025-01-15' })
    expect(await cash('2024-12-01', '2025-01-31')).toMatchObject({ out: 1000 })
  })
})

describe('tenants already billed for the year', () => {
  it('a later void is listed until settled, and re-entering the bill in another year needs a confirmation', async () => {
    const l = await lease()
    const id = await approved({ bill_date: '2025-06-10' })
    await billed(l, 2025, 1000)
    expect((await call('/cam/changed-since-billed')).data).toEqual([])
    await call(`/ap/bills/${id}/void`, { body: { reason: 'wrong company' } })
    expect((await call('/cam/changed-since-billed')).data).toMatchObject([{ lease_id: l, year: 2025, property_name: 'Birch Court', suite: '1', billed_total: 1000, current_total: 0 }])
    const again = (await post('/ap/bills', billBody({ bill_date: '2026-02-01' }))).data
    expect(again.warnings).toMatchObject([{ code: 'replaces_billed', needs_ack: true }])
    expect((await call(`/ap/bills/${again.id}/approve`, { body: { version: 1 } }, 422)).error).toMatch(/pay twice/)
  })

  it('a credit after billing, and a late bill, are listed too; a category the lease does not pay is not', async () => {
    const l = await lease()
    await approved({ bill_date: '2025-06-10' })
    await billed(l, 2025, 1000)
    await approved({ kind: 'credit', bill_number: 'CM-9', bill_date: '2025-07-01' }, { amount: '0.01' })
    expect((await call('/cam/changed-since-billed')).data).toMatchObject([{ billed_total: 1000, current_total: 999.99 }])
    await sb.pg.query(`UPDATE cam_reconciliations SET recoverable_categories = '{taxes}', total_property_recoverable_expenses = 0`)
    expect((await call('/cam/changed-since-billed')).data).toEqual([])
  })

  it('credits larger than the year\'s costs are refused in words, not as a server error', async () => {
    const l = await lease()
    await approved({ kind: 'credit', bill_number: 'CM-2', bill_date: '2025-06-10' })
    const res = await post('/cam/calculate', { lease_id: l, reconciliation_year: 2025 }, 422)
    expect(res.error).toMatch(/credits/i)
  })
})

describe('1099 data', () => {
  const second = async () => {
    const e = (await post('/gl/entities', { name: 'Cedar LLC', accounting_basis: 'cash' })).data.id as string
    await sb.pg.query('UPDATE gl_entities SET ledger_start_date = $1 WHERE id = $2', ['2026-06-01', e])
    const { data } = await sb.client.from('gl_accounts').insert([{ entity_id: e, qb_name: 'Checking', account_type: 'asset', qb_account_type: 'BANK' }, { entity_id: e, qb_name: 'Repairs', account_type: 'expense' }]).select()
    return { entity: e, bank: data!.find((a) => a.qb_name === 'Checking')!.id as string, repairs: data!.find((a) => a.qb_name === 'Repairs')!.id as string }
  }
  it('one company\'s page shows only that company\'s gaps and warnings', async () => {
    const c = await second()
    await pay(await approved({}, { amount: '2500.00' }), '2500.00')
    const b = await approved({ entity_id: c.entity, bill_date: '2026-06-10' }, { account_id: c.repairs, property_id: null, category: null, recoverable: false, tax_box: null, amount: '1999.99' })
    await pay(b, '1999.99', { entity_id: c.entity, account_id: c.bank, payment_date: '2026-06-15' })
    const all = (await call('/tax-forms/1099?year=2026')).data
    expect(all.rows.map((r: Json) => [r.entity_name, r.status, r.amount_cents])).toEqual([['Birch LLC', 'report', 250000], ['Cedar LLC', 'choose_box', 199999]])
    const birch = (await call(`/tax-forms/1099?year=2026&entity_id=${s.entity}`)).data
    expect(birch.warnings).toEqual([])
    expect(birch.missing_w9).toMatchObject([{ report: true, paid_cents: 250000 }])
    const cedar = (await call(`/tax-forms/1099?year=2026&entity_id=${c.entity}`)).data
    expect(cedar.missing_w9).toMatchObject([{ report: false, paid_cents: 199999 }])
    expect(cedar.warnings).toHaveLength(2)
  })
  it('a payment voided after its year ended leaves that year and is pointed out', async () => {
    const b = await approved({ bill_date: '2025-11-10' }, { amount: '5000.00' })
    const p = await pay(b, '5000.00', { payment_date: '2025-12-29', method: 'check', reference: '88' })
    expect((await call('/tax-forms/1099?year=2025')).data).toMatchObject({ rows: [{ status: 'report', amount_cents: 500000 }], warnings: [] })
    await call(`/ap/payments/${p}/void`, { body: { reason: 'never cashed', date: '2026-02-03' } })
    await pay(b, '5000.00', { payment_date: '2026-02-04', method: 'check', reference: '89' })
    const last = (await call('/tax-forms/1099?year=2025')).data
    expect(last.rows).toEqual([])
    expect(last.warnings).toEqual(['Birch LLC: a payment of $5,000.00 to Sample Roofing on 2025-12-29 was voided on 2026-02-03. If a 1099 for 2025 was already sent, ask the CPA about a corrected form.'])
    expect((await call('/tax-forms/1099?year=2026')).data).toMatchObject({ rows: [{ status: 'report', amount_cents: 500000 }], warnings: [] })
  })
})
