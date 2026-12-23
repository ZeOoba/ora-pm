/// <reference types="node" />
// Vendors, bills, payments, aged payables, shared-cost recovery and 1099 data through the real app on every real migration.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())

type Json = Record<string, unknown>
const call = async (path: string, init: { method?: string; body?: unknown } = {}, want = 200) => {
  const res = await sb.request(`/api${path}`, init)
  const json = await res.json() as { data: any; error?: any; total?: number } // eslint-disable-line @typescript-eslint/no-explicit-any
  expect({ path, status: res.status, error: json.error }).toEqual({ path, status: want, error: want < 400 ? undefined : json.error })
  return json
}
const post = (path: string, body: unknown, want = 201) => call(path, { body }, want)

type Setup = { entity: string; bank: string; ap: string; repairs: string; card: string; vendor: string; property: string }
let s: Setup
async function setup(basis: 'accrual' | 'cash', name = `Elm ${basis} LLC`): Promise<Setup> {
  const entity = (await post('/gl/entities', { name, accounting_basis: basis })).data.id as string
  await sb.pg.query('UPDATE gl_entities SET ledger_start_date = $1 WHERE id = $2', ['2026-01-01', entity])
  const { data } = await sb.client.from('gl_accounts').insert([
    { entity_id: entity, qb_name: 'Checking', account_type: 'asset', qb_account_type: 'BANK' }, { entity_id: entity, qb_name: 'Accounts Payable', account_type: 'liability', qb_account_type: 'AP' },
    { entity_id: entity, qb_name: 'Repairs', account_type: 'expense', qb_account_type: 'EXP' }, { entity_id: entity, qb_name: 'Card', account_type: 'liability', qb_account_type: 'CCARD' }]).select()
  const acct = (n: string) => data!.find((a) => a.qb_name === n)!.id as string
  const property = (await sb.client.from('properties').insert({ name: 'Elm Court', address: '1 Sample Way', city: 'Sampleton', state: 'OH', gl_entity_id: entity }).select().single()).data!.id as string
  const vendor = (await post('/vendors', { name: 'Northside Paving', tin_last4: '', tax_classification: 'individual' })).data.id as string
  return { entity, property, vendor, bank: acct('Checking'), ap: acct('Accounts Payable'), repairs: acct('Repairs'), card: acct('Card') }
}
const billBody = (over: Json = {}, line: Json = {}) => ({
  entity_id: s.entity, vendor_id: s.vendor, bill_number: 'INV-1', bill_date: '2026-03-10', due_date: '2026-04-09',
  lines: [{ account_id: s.repairs, amount: '1234.56', property_id: s.property, category: 'maintenance', recoverable: true, tax_box: 'nec', ...line }], ...over,
})
const approved = async (over: Json = {}, line: Json = {}) => {
  const b = (await post('/ap/bills', billBody(over, line))).data
  await call(`/ap/bills/${b.id}/approve`, { body: { version: b.version, acknowledge_warnings: true } })
  return b.id as string
}
const payBody = (bill: string, amount: string, over: Json = {}) => ({ entity_id: s.entity, vendor_id: s.vendor, payment_date: '2026-04-01', method: 'ach', account_id: s.bank, amount, applications: [{ bill_id: bill, amount }], ...over })
const aging = async (asOf: string) => (await call(`/ap/aging?as_of=${asOf}&entity_id=${s.entity}`)).data[0]
const pool = async (year = 2026) => (await call(`/cam/recoverable-expenses?property_id=${s.property}&year=${year}`)).data

beforeEach(async () => { await sb.reset(); s = await setup('accrual') })

describe('bills', () => {
  it('enter, approve, pay in two parts, void the payment, void the bill; aged payables tie at every step', async () => {
    const draft = (await post('/ap/bills', billBody())).data
    expect(draft).toMatchObject({ status: 'draft', total_cents: 123456, version: 1, warnings: [] })
    expect((await call(`/ap/bills/${draft.id}/approve`, { body: { version: 1 } }, 422)).error).toMatch(/accounts payable account/)
    await call(`/ap/payable-accounts/${s.entity}`, { method: 'PUT', body: { account_id: s.ap } })
    const edited = (await post('/ap/bills', { ...billBody({ memo: 'lot 2' }), id: draft.id, version: 1 }, 200)).data
    expect((await call(`/ap/bills/${draft.id}/approve`, { body: { version: 1 } }, 422)).error).toMatch(/someone changed/)
    await call(`/ap/bills/${draft.id}/approve`, { body: { version: edited.version } })
    expect(await aging('2026-04-30')).toMatchObject({ total_cents: 123456, ledger_cents: 123456, tie: 'ties', buckets: { d1_30: 123456 } })
    await post('/ap/payments', payBody(draft.id, '234.56'))
    const p2 = (await post('/ap/payments', payBody(draft.id, '1000.00', { method: 'check', reference: '501' }))).data.id
    expect((await call('/ap/bills?view=paid')).total).toBe(1)
    expect((await call(`/ap/bills/${draft.id}/void`, { body: { reason: 'x' } }, 422)).error).toMatch(/void that first/)
    await call(`/ap/payments/${p2}/void`, { body: { reason: 'lost check', date: '2026-05-01' } })
    expect(await aging('2026-05-01')).toMatchObject({ total_cents: 100000, tie: 'ties' })
    expect(await aging('2026-04-30')).toMatchObject({ total_cents: 0, tie: 'ties' })
    expect((await call(`/ap/bills/${draft.id}`)).data).toMatchObject({ open_cents: 100000, payments: [{ applied_cents: 23456 }, { status: 'void' }] })
    expect((await call(`/ap/payments?entity_id=${s.entity}`)).total).toBe(2)
  })

  it('warns about a look-alike and refuses the same number', async () => {
    await call(`/ap/payable-accounts/${s.entity}`, { method: 'PUT', body: { account_id: s.ap } })
    await approved()
    expect((await post('/ap/bills', billBody({ bill_number: 'inv 1' }), 409)).error).toMatch(/already entered/)
    const b = (await post('/ap/bills', billBody({ bill_number: 'INV-1A', bill_date: '2026-03-12', due_date: null }))).data
    expect(b.warnings).toMatchObject([{ code: 'similar_bill', needs_ack: true }])
    expect((await call(`/ap/bills/${b.id}/approve`, { body: { version: 1 } }, 422)).error).toMatch(/confirm this before/)
    await call(`/ap/bills/${b.id}`, { method: 'DELETE' })
    await call(`/ap/bills/${b.id}`, {}, 404)
  })

  it('never leaks database text, and refuses malformed input before the database', async () => {
    await post('/ap/bills', billBody({ lines: [] }), 422)
    await post('/ap/payments', payBody(s.vendor, '5.00'), 422)
    expect((await post('/ap/bills', billBody({}, { account_id: s.vendor }), 422)).error).toBe('That account belongs to another company')
  })

  it('offers the last coding for the next bill', async () => {
    await post('/ap/bills', billBody())
    expect((await call(`/ap/last-coding?entity_id=${s.entity}&vendor_id=${s.vendor}`)).data).toEqual([
      { account_id: s.repairs, memo: null, property_id: s.property, category: 'maintenance', recoverable: true, tax_box: 'nec' }])
  })
})

describe('shared-cost recovery reads bills once', () => {
  beforeEach(async () => { await call(`/ap/payable-accounts/${s.entity}`, { method: 'PUT', body: { account_id: s.ap } }) })

  it('approval adds the cost, paying does not add it again, a credit lowers it and a void removes it', async () => {
    const draft = (await post('/ap/bills', billBody())).data
    expect((await pool()).total).toBe(0)
    await call(`/ap/bills/${draft.id}/approve`, { body: { version: 1 } })
    expect(await pool()).toMatchObject({ total: 1234.56, count: 1, by_category: { maintenance: 1234.56 } })
    const p = (await post('/ap/payments', payBody(draft.id, '1234.56'))).data.id
    expect((await pool()).total).toBe(1234.56)
    const credit = await approved({ kind: 'credit', bill_number: 'CM-1' }, { amount: '34.56' })
    expect((await pool()).total).toBe(1200)
    await call(`/ap/bills/${credit}/void`, { body: { reason: 'not ours' } })
    await call(`/ap/payments/${p}/void`, { body: { reason: 'bounced' } })
    await call(`/ap/bills/${draft.id}/void`, { body: { reason: 'entered twice' } })
    expect(await pool()).toMatchObject({ total: 0, count: 0 })
  })

  it('a cost already typed under Expenses must be confirmed; the same invoice typed later is refused', async () => {
    const typed = { property_id: s.property, expense_date: '2026-03-15', category: 'maintenance', vendor: 'Northside', amount: 1234.56, recoverable: true }
    await post('/expenses', typed)
    const b = (await post('/ap/bills', billBody())).data
    expect(b.warnings).toMatchObject([{ code: 'expense_exists', needs_ack: true }])
    await call(`/ap/bills/${b.id}/approve`, { body: { version: 1 } }, 422)
    await call(`/ap/bills/${b.id}/approve`, { body: { version: 1, acknowledge_warnings: true } })
    await post('/expenses', { ...typed, invoice_ref: 'INV-1' }, 400)
  })

  it('an expense that came from a bill cannot be edited, removed or forged by hand', async () => {
    const id = await approved()
    const row = (await sb.client.from('expenses').select('*').single()).data!
    expect((await sb.client.from('expenses').update({ amount: 1 }).eq('id', row.id)).error?.message).toMatch(/comes from a bill/)
    expect((await sb.client.from('expenses').delete().eq('id', row.id)).error?.message).toMatch(/comes from a bill/)
    expect((await sb.client.from('expenses').insert({ ...row, id: undefined, amount: 5 })).error?.message).toMatch(/does not match the bill/)
    expect((await sb.client.from('expenses').insert({ property_id: s.property, expense_date: '2026-01-01', category: 'other', amount: -5 })).error?.message).toMatch(/expenses_amount_check/)
    expect((await pool()).total).toBe(1234.56)
    expect(id).toBeTruthy()
  })

  it('bills from before the ledger start are not added again, and unshared lines stay out of the pool', async () => {
    await approved({ bill_number: 'OLD', bill_date: '2025-12-01', due_date: '2025-12-31', is_opening: true })
    await approved({ bill_number: 'OWN' }, { recoverable: false })
    expect((await pool(2025)).total).toBe(0)
    expect((await pool()).total).toBe(0)
    expect((await sb.client.from('expenses').select('id')).data).toHaveLength(1)
  })

  it('says when the year is already billed to tenants', async () => {
    const unit = (await sb.client.from('units').insert({ property_id: s.property, suite: '1', sf: 100 }).select().single()).data!
    const tenant = (await sb.client.from('tenants').insert({ name: 'Sample Tenant' }).select().single()).data!
    const lease = (await sb.client.from('leases').insert({ unit_id: unit.id, tenant_id: tenant.id, status: 'active', start_date: '2025-01-01', end_date: '2027-12-31', base_rent_monthly: 10 }).select().single()).data!
    await sb.pg.query(`INSERT INTO cam_reconciliations (lease_id, reconciliation_year, tenant_pro_rata_share_pct, status) VALUES ($1, 2026, 0.1, 'billed')`, [lease.id])
    expect((await post('/ap/bills', billBody())).data.warnings).toMatchObject([{ code: 'shared_costs_billed', needs_ack: true }])
  })
})

describe('cash basis', () => {
  it('recognizes expense when paid, not when approved', async () => {
    s = { ...(await (async () => { await sb.reset(); return setup('cash') })()) }
    const id = await approved()
    const spent = async () => Number((await sb.client.rpc('gl_account_balance', { p_entity_id: s.entity, p_account_id: s.repairs, p_as_of: '2026-12-01' })).data)
    expect(await spent()).toBe(0)
    expect(await aging('2026-03-31')).toMatchObject({ total_cents: 123456, tie: 'cash' })
    await post('/ap/payments', payBody(id, '200.00', { method: 'credit_card', account_id: s.card }))
    expect(await spent()).toBe(20000)
  })
})

describe('1099 data', () => {
  it('totals by date paid, excludes cards and voids, lists missing W-9s, corrects a box and exports CSV', async () => {
    await call(`/ap/payable-accounts/${s.entity}`, { method: 'PUT', body: { account_id: s.ap } })
    const b = await approved({}, { amount: '5000.00', tax_box: null })
    await post('/ap/payments', payBody(b, '2000.00'))
    await post('/ap/payments', payBody(b, '500.00', { method: 'credit_card', account_id: s.card }))
    const v = (await post('/ap/payments', payBody(b, '700.00'))).data.id
    await call(`/ap/payments/${v}/void`, { body: { reason: 'wrong vendor' } })
    let t = (await call('/tax-forms/1099?year=2026')).data
    expect(t.rows).toMatchObject([{ status: 'choose_box', amount_cents: 200000 }])
    const lines = (await call(`/tax-forms/1099/lines?year=2026&entity_id=${s.entity}&vendor_id=${s.vendor}`)).data
    await call('/tax-forms/1099/box', { body: { line_ids: [lines[0].line_id], box: 'nec' } })
    t = (await call(`/tax-forms/1099?year=2026&entity_id=${s.entity}`)).data
    expect(t.rows).toMatchObject([{ status: 'report', form: '1099-NEC', amount_cents: 200000, threshold_cents: 200000, missing: ['W-9', 'taxpayer id digits'] }])
    expect(t.card).toMatchObject([{ amount_cents: 50000 }])
    expect((await call('/tax-forms/1099?year=2025')).data.rows).toEqual([])
    const csv = await sb.request('/api/tax-forms/1099.csv?year=2026')
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/)
    expect(await csv.text()).toContain('Northside Paving,,,1099-NEC,1a,Services,2000.00,2000.00,At or over the limit')
  })
})

describe('vendors', () => {
  it('saves, lists, refuses a duplicate name and a full taxpayer id', async () => {
    expect((await call('/vendors')).data).toMatchObject([{ name: 'Northside Paving', tin_last4: null }])
    expect((await post('/vendors', { name: ' northside paving ' }, 409)).error).toMatch(/already exists/)
    await post('/vendors', { name: 'X', notes: '12-3456789' }, 422)
    expect((await call(`/vendors/${s.vendor}`, { method: 'PUT', body: { tin_last4: '6789', w9_received_on: '2026-02-01', default_tax_box: 'nec' } })).data).toMatchObject({ tin_last4: '6789' })
    await call(`/vendors/${s.entity}`, { method: 'PUT', body: { trade: 'x' } }, 404)
  })
})
