/// <reference types="node" />
// A chargeback from the work order to the general ledger and back: charge, pay, void, with a month locked in
// between, for an accrual and a cash company. Every figure is read from the raw journal lines.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ledgerToday } from '../../server/lib/gl'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
const today = ledgerToday()
const thisMonth = `${today.slice(0, 7)}-01`
/** The last day of the previous month, and its first day (the ledger's start). */
const lastMonthEnd = new Date(Date.parse(`${thisMonth}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
const start = `${lastMonthEnd.slice(0, 7)}-01`
const uuid = () => crypto.randomUUID()

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are asserted field by field
type Json = any
async function call(path: string, body?: unknown, want = 200, method?: string): Promise<Json> {
  const res = await sb.request(path, { body, method })
  const json = await res.json()
  expect(res.status, `${path} ${JSON.stringify(json)}`).toBe(want)
  return (json as Json).data
}
/** The database's own today, so the test can charge in a month that is then locked. */
const setToday = (d: string | null) => sb.pg.exec(d
  ? `CREATE OR REPLACE FUNCTION gl_today() RETURNS date LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$ SELECT DATE '${d}' $$`
  : `CREATE OR REPLACE FUNCTION gl_today() RETURNS date LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$ SELECT (pg_catalog.now() AT TIME ZONE 'America/Chicago')::date $$`)

type Co = { entity: string; property: string; unit: string; lease: string; tenant: string; acct: Record<string, string> }
async function company(basis: 'accrual' | 'cash'): Promise<Co> {
  const [entity, property, unit, lease, tenant] = [uuid(), uuid(), uuid(), uuid(), uuid()]
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${entity}', 'Sample ${basis} LLC ${entity.slice(0, 4)}', '${basis}');
    INSERT INTO properties (id, name, address, city, state, gl_entity_id) VALUES ('${property}', 'Sample ${basis} Park', '1 Sample Way', 'Sampleton', 'OH', '${entity}');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('${unit}', '${property}', '100', 5000);
    INSERT INTO tenants (id, name) VALUES ('${tenant}', 'Sample ${basis} Tenant');
    INSERT INTO leases (id, tenant_id, unit_id, status, start_date, end_date, base_rent_monthly) VALUES ('${lease}', '${tenant}', '${unit}', 'active', '2020-01-01', '2035-12-31', 1000);`)
  const acct: Record<string, string> = {}
  for (const [name, type] of [['Checking', 'asset'], ['Receivable', 'asset'], ['Undeposited', 'asset'], ['Prepaid', 'liability'], ['Equity', 'equity'], ['Rent', 'income'], ['Tenant repairs', 'income']]) {
    acct[name] = uuid()
    await sb.pg.query('INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ($1, $2, $3, $4)', [acct[name], entity, name, type])
  }
  await call(`/api/gl/entities/${entity}/ar/accounts`, { roles: { ...(basis === 'accrual' ? { ar: acct.Receivable } : { prepaid_rent: acct.Prepaid }), undeposited_funds: acct.Undeposited, rent: acct.Rent, other: acct['Tenant repairs'] } }, 200, 'PUT')
  const { error } = await sb.client.rpc('gl_post_opening_balance', { p_entity_id: entity, p_start_date: start, p_posted_by: 'tester',
    p_lines: [{ account_id: acct.Checking, debit_cents: 500_000 }, { account_id: acct.Equity, credit_cents: 500_000 }] })
  expect(error).toBeNull()
  await call(`/api/gl/entities/${entity}/ar/tieout`, {}, 201)
  return { entity, property, unit, lease, tenant, acct }
}
/** Preview, then post, everything through a date. Returns how many items posted. */
async function run(co: Co, through = today): Promise<number> {
  const plan = await call(`/api/gl/entities/${co.entity}/ar/run`, { through })
  const done = await call(`/api/gl/entities/${co.entity}/ar/run`, { through, apply: true, expected_plan_hash: plan.plan_hash }, plan.items.length ? 201 : 200)
  return done.posted
}
/** Debit less credit, by account, for entries dated from..to; accounts at zero are left out. */
async function moved(co: Co, from = start, to = today): Promise<Record<string, number>> {
  const { rows } = await sb.pg.query<{ n: string; c: string }>(`SELECT a.qb_name AS n, sum(l.debit_cents - l.credit_cents)::text AS c FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
    JOIN gl_accounts a ON a.id = l.account_id WHERE e.entity_id = $1 AND e.source <> 'opening_balance' AND e.entry_date BETWEEN $2 AND $3 GROUP BY 1 HAVING sum(l.debit_cents - l.credit_cents) <> 0 ORDER BY 1`, [co.entity, from, to])
  return Object.fromEntries(rows.map((r) => [r.n, Number(r.c)]))
}
const owed = async (co: Co) => Math.round(Number((await sb.pg.query<{ balance: string }>('SELECT balance FROM ar_ledger WHERE lease_id = $1', [co.lease])).rows[0].balance) * 100)
const pay = (co: Co, dollars: string, date: string) => sb.pg.query(`INSERT INTO payments (lease_id, payment_date, amount, method, idempotency_key) VALUES ($1, $2, $3, 'check', $4)`, [co.lease, date, dollars, uuid()])
/** A finished work order the tenant pays for. */
async function work(co: Co): Promise<string> {
  const { id } = await call('/api/work-orders', { request_id: uuid(), property_id: co.property, unit_id: co.unit, lease_id: co.lease, title: 'Dock door', description: 'Hit by a truck', category: 'doors_docks', urgency: 'routine' }, 201)
  await call(`/api/work-orders/${id}/update`, { version: 1, status: 'assigned', assignee: 'Our own crew', payer: 'tenant' })
  await call(`/api/work-orders/${id}/update`, { version: 2, status: 'done' })
  return id
}
const charge = async (co: Co, id: string, attempt: number, amount: string) =>
  (await call(`/api/work-orders/${id}/charge`, { attempt, lease_id: co.lease, amount, due_date: today, description: 'Dock door repair', over_cost_reason: 'Quoted price' }, 201)).charge_id as string
/** Locks last month without a close, which needs the close to start this month. */
async function lock(co: Co) {
  await call('/api/close/adopt', { entity_ids: [co.entity], month: thisMonth.slice(0, 7) })
  await call('/api/gl/periods/lock', { entity_id: co.entity, period_start: start })
}
const voidIt = (id: string, chargeId: string) => call(`/api/work-orders/${id}/charge/${chargeId}/void`, { reason: 'Our door failed first' })

beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())

describe('chargeback in the journal', () => {
  it('accrual: charge, part payment, lock the month, void, charge again', async () => {
    const co = await company('accrual')
    const id = await work(co)
    await setToday(lastMonthEnd)
    const first = await charge(co, id, 1, '123.45')
    expect(await charge(co, id, 1, '123.45')).toBe(first)
    await pay(co, '100.00', lastMonthEnd)
    expect(await run(co, lastMonthEnd)).toBe(2)
    await setToday(null)
    const before = await moved(co, start, lastMonthEnd)
    expect(before).toEqual({ Receivable: 2345, 'Tenant repairs': -12345, Undeposited: 10000 })
    expect(await run(co)).toBe(0)

    await lock(co)
    await voidIt(id, first)
    await voidIt(id, first) // a second click changes nothing
    expect(await run(co)).toBe(1)
    expect(await run(co)).toBe(0)
    expect(await moved(co, start, lastMonthEnd)).toEqual(before) // the locked month is untouched
    expect(await moved(co, thisMonth)).toEqual({ Receivable: -12345, 'Tenant repairs': 12345 })
    expect(await moved(co)).toEqual({ Receivable: -10000, Undeposited: 10000 }) // the tenant's credit
    expect(await owed(co)).toBe(-10000)

    await charge(co, id, 2, '80.01')
    expect(await run(co)).toBe(1)
    expect(await moved(co)).toEqual({ Receivable: -1999, 'Tenant repairs': -8001, Undeposited: 10000 })
    expect(await owed(co)).toBe(-1999)
  })

  it('cash: income only when paid, back to the tenant\'s credit on a void, in an open month', async () => {
    const co = await company('cash')
    const id = await work(co)
    await setToday(lastMonthEnd)
    const first = await charge(co, id, 1, '123.45')
    await run(co, lastMonthEnd)
    expect(await moved(co)).toEqual({}) // nothing until money arrives
    await pay(co, '100.00', lastMonthEnd)
    await run(co, lastMonthEnd)
    await setToday(null)
    const before = await moved(co, start, lastMonthEnd)
    expect(before).toEqual({ 'Tenant repairs': -10000, Undeposited: 10000 })

    await lock(co)
    await voidIt(id, first)
    await run(co)
    expect(await run(co)).toBe(0)
    expect(await moved(co, start, lastMonthEnd)).toEqual(before)
    expect(await moved(co, thisMonth)).toEqual({ Prepaid: -10000, 'Tenant repairs': 10000 })

    await charge(co, id, 2, '80.01')
    await run(co)
    expect(await moved(co)).toEqual({ Prepaid: -1999, 'Tenant repairs': -8001, Undeposited: 10000 })
    expect(await owed(co)).toBe(-1999)
  })

  it.each(['accrual', 'cash'] as const)('%s: a charge whose month was locked before it posted, and one voided before it posted', async (basis) => {
    const co = await company(basis)
    const [late, never] = [await work(co), await work(co)]
    await setToday(lastMonthEnd)
    await charge(co, late, 1, '50.00')
    await setToday(null)
    await lock(co)
    await voidIt(never, await charge(co, never, 1, '77.77'))
    await pay(co, '50.00', today)
    await run(co)
    expect(await run(co)).toBe(0)
    expect(await moved(co, start, lastMonthEnd)).toEqual({})
    expect(await moved(co)).toEqual({ 'Tenant repairs': -5000, Undeposited: 5000 })
    expect(await owed(co)).toBe(0)
  })

  it('leaves monthly billing, autopay, late fees and ordinary deletes alone', async () => {
    const co = await company('accrual')
    const first = await charge(co, await work(co), 1, '123.45')
    const cron = async (path: string) => {
      const res = await sb.request(`/api/cron/${path}`, { method: 'POST', body: {}, admin: null, headers: { Authorization: 'Bearer local-cron-secret' } })
      expect(res.status, await res.clone().text()).toBe(200)
      return res.json() as Promise<Json>
    }
    await cron('monthly-billing'); await cron('monthly-billing')
    const { data: rows } = await sb.client.from('charges').select('id, type, amount, source').eq('lease_id', co.lease)
    expect(rows!.map((r) => [r.type, r.amount, r.source]).sort()).toEqual([['other', 123.45, 'manual'], ['rent', 1000, 'auto']])
    const monthEnd = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10)
    const { data: reserved } = await sb.client.rpc('reserve_autopay_payment', { p_lease_id: co.lease, p_period_start: thisMonth, p_period_end: monthEnd, p_payment_date: today })
    expect(reserved).toMatchObject({ amount_cents: 100_000 }) // rent only, never the repair
    await cron('delinquency-check')
    expect((await sb.client.from('charges').select('id').eq('lease_id', co.lease).eq('type', 'late_fee')).data).toEqual([])
    const manual = await sb.request('/api/charges', { body: { lease_id: co.lease, charge_date: today, due_date: today, period_start: today, period_end: today, type: 'other', amount: 5 } })
    const { data } = await manual.json() as Json
    expect((await sb.request(`/api/charges/${data.id}`, { method: 'DELETE' })).status).toBe(200)
    const refused = await sb.request(`/api/charges/${first}`, { method: 'DELETE' })
    expect(refused.status).toBe(409)
    expect((await refused.json() as Json).error).toMatch(/void it there/)
  })
})
