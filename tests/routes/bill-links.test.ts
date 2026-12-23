/// <reference types="node" />
// 0052 through the real app on every real migration: a bill paid by another company, work order costs on bills, and
// settling the notice that a billed year's shared costs changed.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ledgerToday } from '../../server/lib/gl'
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

type Co = { id: string; acct: Record<string, string> }
async function company(name: string): Promise<Co> {
  const id = (await post('/gl/entities', { name, accounting_basis: 'accrual' })).data.id as string
  await sb.pg.query('UPDATE gl_entities SET ledger_start_date = $1 WHERE id = $2', ['2025-01-01', id])
  const { data } = await sb.client.from('gl_accounts').insert([['Checking', 'asset', 'BANK'], ['Payables', 'liability', 'AP'], ['Repairs', 'expense', 'EXP'], ['Due from', 'asset', 'OCASSET'], ['Due to', 'liability', 'OCLIAB']]
    .map(([qb_name, account_type, qb_account_type]) => ({ entity_id: id, qb_name, account_type, qb_account_type }))).select()
  const acct = Object.fromEntries(data!.map((a) => [a.qb_name as string, a.id as string]))
  await sb.client.from('gl_account_roles').insert([['accounts_payable', 'Payables'], ['due_from_affiliates', 'Due from'], ['due_to_affiliates', 'Due to']]
    .map(([role, n]) => ({ entity_id: id, role, account_id: acct[n], updated_by: 'x' })))
  return { id, acct }
}
let elm: Co, oak: Co, vendor: string, property: string
beforeEach(async () => {
  await sb.reset()
  elm = await company('Elm LLC')
  oak = await company('Oak LLC')
  property = (await sb.client.from('properties').insert({ name: 'Elm Court', address: '1 Sample Way', city: 'Sampleton', state: 'OH', gl_entity_id: elm.id }).select().single()).data!.id as string
  vendor = (await post('/vendors', { name: 'Sample Roofing', tax_classification: 'individual' })).data.id as string
})
const draft = async (over: Json = {}, line: Json = {}) => (await post('/ap/bills', {
  entity_id: elm.id, vendor_id: vendor, bill_number: 'INV-1', bill_date: '2026-03-10',
  lines: [{ account_id: elm.acct.Repairs, amount: '2500.00', property_id: property, category: 'maintenance', recoverable: true, tax_box: 'nec', ...line }], ...over })).data
const approve = (b: Json, want = 200) => call(`/ap/bills/${b.id}/approve`, { body: { version: b.version, acknowledge_warnings: true } }, want)
const approved = async (over: Json = {}, line: Json = {}) => { const b = await draft(over, line); await approve(b); return b.id as string }

describe('a bill paid by another company', () => {
  it('posts in both, once at the bank, ties everywhere, and goes on the chosen company’s 1099 data', async () => {
    const bill = await approved()
    const body = { entity_id: elm.id, payer_entity_id: oak.id, vendor_id: vendor, payment_date: '2026-03-20', method: 'check', reference: '77', account_id: oak.acct.Checking, amount: '2400.00', applications: [{ bill_id: bill, amount: '2400.00' }] }
    await post('/ap/payments', { ...body, payer_entity_id: elm.id }, 422)
    expect((await post('/ap/payments', { ...body, account_id: elm.acct.Checking }, 422)).error).toBe('Choose an account of the company that paid')
    const id = (await post('/ap/payments', body)).data.id

    expect((await call(`/ap/aging?as_of=2026-03-31&entity_id=${elm.id}`)).data[0]).toMatchObject({ total_cents: 10000, tie: 'ties' })
    const affiliates = async () => Promise.all([elm, oak].map(async (co) => (await sb.client.rpc('close_check_affiliates', { p_entity_id: co.id, p_month_end: '2026-03-31' })).data))
    expect(await affiliates()).toMatchObject([[{ ok: true }], [{ ok: true }]])

    // Bank matching: one line, in the company that paid.
    const items = async (co: Co) => {
      const bank = (await post('/banking/accounts', { entity_id: co.id, account_id: co.acct.Checking, name: 'Checking', last4: '1234', opening_date: '2025-12-31', opening_balance: '0' })).data.id
      return (await call(`/banking/accounts/${bank}/suggestions`)).data.open_items as Json[]
    }
    expect(await items(oak)).toMatchObject([{ amount_cents: -240000 }])
    expect(await items(elm)).toEqual([])

    expect((await call('/tax-forms/1099?year=2026')).data).toMatchObject({ rows: [{ entity_name: 'Elm LLC' }], affiliates: { basis: 'owed' } })
    const paid = (await call('/tax-forms/1099?year=2026&affiliates=paid')).data
    expect(paid.rows).toMatchObject([{ entity_name: 'Oak LLC', amount_cents: 240000, status: 'report', notes: ['Includes $2400.00 paid for Elm LLC'] }])
    expect(paid.warnings.join()).toMatch(/Ask the CPA/)
    const owed = (await call('/tax-forms/1099?year=2026&affiliates=owed')).data
    expect(owed.rows).toMatchObject([{ entity_name: 'Elm LLC', amount_cents: 240000, notes: ['Includes $2400.00 paid by Oak LLC'] }])
    expect((await call(`/tax-forms/1099/lines?year=2026&entity_id=${oak.id}&vendor_id=${vendor}&affiliates=paid`)).data).toHaveLength(1)
    expect((await call(`/tax-forms/1099/lines?year=2026&entity_id=${oak.id}&vendor_id=${vendor}&affiliates=owed`)).data).toHaveLength(0)

    // One choice for the year, kept: two people, or two exports, cannot use different rules and report it twice or not at all.
    await call('/tax-forms/1099/affiliates', { method: 'PUT', body: { year: 2026, basis: 'sometimes' } }, 422)
    for (const [basis, on, off] of [['owed', elm, oak], ['paid', oak, elm]] as const) {
      await call('/tax-forms/1099/affiliates', { method: 'PUT', body: { year: 2026, basis } })
      expect((await call(`/tax-forms/1099?year=2026&entity_id=${on.id}`)).data).toMatchObject({ rows: [{ amount_cents: 240000 }], affiliates: { basis, any: true } })
      expect((await call(`/tax-forms/1099?year=2026&entity_id=${off.id}`)).data).toMatchObject({ rows: [], affiliates: { basis, any: true } })
      expect((await call(`/tax-forms/1099/lines?year=2026&entity_id=${on.id}&vendor_id=${vendor}`)).data).toHaveLength(1)
    }
    expect((await sb.client.from('tax_1099_choices').select('year, set_by')).data).toMatchObject([{ year: 2026, set_by: expect.stringContaining('@') }])

    expect((await call(`/ap/payments?entity_id=${oak.id}`)).data).toMatchObject([{ entity_name: 'Elm LLC', payer_name: 'Oak LLC', account_name: 'Checking' }])
    expect((await call(`/ap/bills/${bill}`)).data.payments).toMatchObject([{ payer_name: 'Oak LLC' }])
    // Dating the void: a month closed in either company counts, and the bill cannot be voided before its payment was.
    await sb.pg.query(`SELECT gl_lock_period('${oak.id}', '2026-09-01', 'test')`)
    expect((await call(`/ap/payments/${id}/void-dates`)).data).toMatchObject({ from: '2026-03-20', locked: ['2026-09'] })
    await call(`/ap/payments/${id}/void`, { body: { reason: 'stopped', date: '2026-03-25' } })
    expect((await call(`/ap/bills/${bill}/void-dates`)).data).toMatchObject({ from: '2026-03-25', locked: [] })
    expect(await affiliates()).toMatchObject([[{ ok: true }], [{ ok: true }]])
    for (const [co, name] of [[elm, 'Due to'], [oak, 'Due from'], [oak, 'Checking']] as const) {
      expect((await sb.client.rpc('gl_account_balance', { p_entity_id: co.id, p_account_id: co.acct[name], p_as_of: '2026-03-25' })).data).toBe(0)
    }
  })
})

describe('work order costs on bills', () => {
  const lease = async () => {
    const unit = (await sb.client.from('units').insert({ property_id: property, suite: '1', sf: 100 }).select().single()).data!.id
    const tenant = (await sb.client.from('tenants').insert({ name: 'Sample Tenant' }).select().single()).data!.id
    return { unit, id: (await sb.client.from('leases').insert({ unit_id: unit, tenant_id: tenant, status: 'active', start_date: '2024-01-01', end_date: '2030-12-31', base_rent_monthly: 10 }).select().single()).data!.id as string }
  }
  async function work() {
    const l = await lease()
    const id = (await post('/work-orders', { request_id: crypto.randomUUID(), property_id: property, unit_id: l.unit, lease_id: l.id, title: 'Roof leak', description: 'Leak', category: 'roof', urgency: 'low', share_with_tenant: false })).data.id as string
    let version = 1
    for (const step of [{ status: 'assigned', vendor_id: vendor, payer: 'tenant', acknowledge_warnings: true }, { status: 'in_progress' }, { status: 'done' }]) {
      version = (await call(`/work-orders/${id}`)).data.work_order.version
      await call(`/work-orders/${id}/update`, { body: { version, ...step } })
    }
    const cost = (await post(`/work-orders/${id}/costs`, { request_id: crypto.randomUUID(), vendor_id: vendor, cost_date: '2026-03-08', amount: '2500.00', description: 'Patch' })).data.id as string
    const charge = (want = 201) => post(`/work-orders/${id}/charge`, { attempt: 1, lease_id: l.id, amount: '2500.00', due_date: ledgerToday(), description: 'Roof' }, want)
    return { id, cost, charge }
  }

  it('shared bill first: the match is suggested on both pages, and the tenant cannot be charged until it is answered', async () => {
    const bill = await approved()
    const w = await work()
    expect((await call(`/work-orders/${w.id}/bills`)).data).toMatchObject([{ bill_id: bill, cost_id: w.cost, why: 'amount', state: 'open', shared: true, charged_cents: 0 }])
    expect((await call(`/ap/bills/${bill}/work-orders`)).data).toMatchObject([{ work_order_id: w.id, work_order_title: 'Roof leak' }])
    expect((await w.charge(422)).error).toMatch(/every tenant already shares it/)
    await call(`/work-orders/${w.id}/costs/${w.cost}/bill`, { body: { bill_id: bill } })
    expect((await call(`/work-orders/${w.id}/bills`)).data).toMatchObject([{ state: 'linked' }])
    expect((await w.charge(422)).error).toMatch(/together more than the bill/)
    await call(`/work-orders/${w.id}/costs/${w.cost}/bill`, { body: { bill_id: null } })
    await call(`/work-orders/${w.id}/different-bill`, { body: { bill_id: bill, reason: '' } }, 422)
    await call(`/work-orders/${w.id}/different-bill`, { body: { bill_id: bill, reason: 'Other roof' } })
    await w.charge()
  })

  it('tenant first: a look-alike shared bill cannot be approved by ticking the box', async () => {
    const w = await work()
    await w.charge()
    const b = await draft()
    expect(b.warnings).toMatchObject([{ code: 'tenant_charged' }])
    expect((await approve(b, 422)).error).toMatch(/say why it is different work/)
    await call(`/work-orders/${w.id}/costs/${w.cost}/bill`, { body: { bill_id: b.id } })
    expect((await approve(b, 422)).error).toMatch(/one tenant is charged/)
    const fixed = (await post('/ap/bills', { id: b.id, version: b.version, entity_id: elm.id, vendor_id: vendor, bill_number: 'INV-1', bill_date: '2026-03-10', lines: [{ account_id: elm.acct.Repairs, amount: '2500.00', property_id: property, category: 'maintenance', recoverable: false }] }, 200)).data
    await approve(fixed)
  })

  it('refuses a cost of another work order', async () => {
    const w = await work()
    await call(`/work-orders/${crypto.randomUUID()}/costs/${w.cost}/bill`, { body: { bill_id: null } }, 404)
  })

  describe('settling a changed year', () => {
    let l: string, rec: string
    const changed = async () => (await call('/cam/changed-since-billed')).data as Json[]
    const settled = async () => (await call('/cam/changed-since-billed/settled')).data as Json[]
    const settle = (over: Json = {}, want = 200) => call('/cam/changed-since-billed/settle', { body: { reconciliation_ids: [rec], current_total: '2500.00', reason: 'Credited their share', ...over } }, want)
    beforeEach(async () => {
      l = (await lease()).id
      rec = (await sb.pg.query<{ id: string }>(`INSERT INTO cam_reconciliations (lease_id, reconciliation_year, total_property_recoverable_expenses, tenant_pro_rata_share_pct, status, billed_date) VALUES ($1, 2026, 1000, 0.1, 'billed', '2026-01-01') RETURNING id`, [l])).rows[0].id
      await approved()
    })

    it('goes away with a reason and a linked credit, and stays in the history', async () => {
      expect(await changed()).toMatchObject([{ id: rec, billed_total: 1000, current_total: 2500 }])
      const credit = (await sb.client.from('payments').insert({ lease_id: l, payment_date: '2026-04-01', amount: 150, method: 'other', notes: 'Shared cost credit', idempotency_key: 'k1' }).select().single()).data!.id
      expect((await call(`/cam/changed-since-billed/${rec}/links`)).data).toMatchObject([{ kind: 'payment', id: credit, amount: 150, note: 'Shared cost credit' }])
      await settle({ reason: ' ' }, 422)
      expect((await settle({ current_total: '2499.99' }, 422)).error).toMatch(/changed again/)
      expect((await settle({ link: { kind: 'charge', id: credit } }, 422)).error).toMatch(/not on this tenant/)
      await settle({ link: { kind: 'payment', id: credit } })
      expect(await changed()).toEqual([])
      expect(await settled()).toMatchObject([{ reason: 'Credited their share', link_id: credit, link_amount: 150 }])
      await settle({}, 409)
      // the credit is deleted: the notice is back
      await sb.pg.query('DELETE FROM payments WHERE id = $1', [credit])
      expect(await changed()).toHaveLength(1)
    })

    it('comes back when the costs change again, or when it is undone', async () => {
      await settle()
      const second = await approved({ bill_number: 'INV-2' }, { amount: '5.00' })
      expect(await changed()).toMatchObject([{ current_total: 2505 }])
      expect(await settled()).toEqual([])
      await settle({ current_total: '2505.00', reason: 'Too small to adjust' })
      const [row] = await settled()
      await call(`/cam/changed-since-billed/settled/${row.settlement_id}/undo`, { body: {} })
      await call(`/cam/changed-since-billed/settled/${row.settlement_id}/undo`, { body: {} }, 404)
      expect(await changed()).toHaveLength(1)
      // back to the total settled first: that settlement was replaced, so a person decides again
      await call(`/ap/bills/${second}/void`, { body: { reason: 'x' } })
      expect(await changed()).toHaveLength(1)
      expect((await sb.client.from('cam_cost_settlements').update({ reason: 'edited' }).eq('reconciliation_id', rec)).error?.message).toMatch(/cannot be edited/)
    })

    it('one credit does not settle two changes', async () => {
      const credit = async (k: string) => (await sb.client.from('payments').insert({ lease_id: l, payment_date: '2026-04-01', amount: 150, method: 'other', idempotency_key: k }).select().single()).data!.id
      const link = { kind: 'payment', id: await credit('k1') }
      await settle({ link })
      const [row] = await settled()
      await call(`/cam/changed-since-billed/settled/${row.settlement_id}/undo`, { body: {} })
      await settle({ link, reason: 'Same credit, better reason' })
      await approved({ bill_number: 'INV-2' }, { amount: '5000.00' })
      expect((await settle({ current_total: '7500.00', link }, 422)).error).toMatch(/already settled another change/)
      await settle({ current_total: '7500.00', link: { kind: 'payment', id: await credit('k2') } })
      // nor another year of the same lease
      await sb.pg.query(`INSERT INTO cam_reconciliations (lease_id, reconciliation_year, total_property_recoverable_expenses, tenant_pro_rata_share_pct, status, billed_date) VALUES ($1, 2025, 10, 0.1, 'billed', '2026-01-01')`, [l])
      const [old] = await changed()
      expect((await settle({ reconciliation_ids: [old.id], current_total: '0', link: (await settled()).map((s) => ({ kind: 'payment', id: s.link_id }))[0] }, 422)).error).toMatch(/already settled another change/)
    })

    it('settles one property and year at a time, whatever totals happen to match', async () => {
      const l2 = (await lease()).id
      const other = (await sb.pg.query<{ id: string }>(`INSERT INTO cam_reconciliations (lease_id, reconciliation_year, total_property_recoverable_expenses, tenant_pro_rata_share_pct, status, billed_date) VALUES ($1, 2026, 2000, 0.1, 'billed', '2026-01-01') RETURNING id`, [l2])).rows[0].id
      expect((await settle({ reconciliation_ids: [rec, other] }, 422)).error).toMatch(/same change/)
      expect(await changed()).toHaveLength(2)
    })
  })
})
