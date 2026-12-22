/// <reference types="node" />
// Independent review of bank matching on the real schema, both accounting bases: what every other module puts on
// the bank account is offered once, and never posted a second time from the bank line.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())

type J = { status: number; data: any; error?: any } // eslint-disable-line @typescript-eslint/no-explicit-any
const call = async (path: string, body?: unknown, method?: string): Promise<J> => {
  const res = await sb.request(`/api${path}`, { body, method })
  return { status: res.status, ...((await res.json()) as Omit<J, 'status'>) }
}
const ok = async (path: string, body?: unknown, method?: string) => { const r = await call(path, body, method); expect({ path, status: r.status < 300, error: r.error }).toEqual({ path, status: true, error: undefined }); return r.data }
const id = (k: string, n: number) => `7${k}000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const E = id('e', 1)
const A = (n: number) => id('a', n)
const L = (n: number) => id('1', n)
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const sql = async <T>(q: string) => (await sb.pg.query<T>(q)).rows
let bank = ''
let lines = 0

/** 1 checking, 2 receivables, 3 undeposited, 4 deposits held, 5 prepaid, 6 equity, 7 rent, 8 other income, 9 payables, 10 repairs, 11 contributions, 12 distributions, 13 cash advances. */
async function company(basis: 'accrual' | 'cash') {
  const types = ['asset', 'asset', 'asset', 'liability', 'liability', 'equity', 'income', 'income', 'liability', 'expense', 'equity', 'equity', 'asset']
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E}', 'Review ${basis} LLC', '${basis}');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES ${types.map((t, i) => `('${A(i + 1)}', '${E}', 'Account ${i + 1}', '${t}', ${i === 0 ? "'BANK'" : i === 8 ? "'AP'" : 'NULL'})`).join(',')};
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ${[['ar', 2], ['undeposited_funds', 3], ['security_deposit', 4], ['prepaid_rent', 5], ['rent', 7], ['other', 8]].map(([r, a]) => `('${E}', '${r}', '${A(a as number)}', 't')`).join(',')};
    INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES ${[['accounts_payable', 9], ['deposits_held', 4], ['member_contributions', 11], ['member_distributions', 12]].map(([r, a]) => `('${E}', '${r}', '${A(a as number)}', 't')`).join(',')};
    INSERT INTO properties (id, name, address, city, state, gl_entity_id) VALUES ('${id('b', 1)}', 'Review Park', '1 Sample Way', 'Sampleton', 'OH', '${E}');
    INSERT INTO units (id, property_id, suite, sf) SELECT ('7c000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, '${id('b', 1)}', g::text, 1000 FROM generate_series(1, 2) g;
    INSERT INTO tenants (id, name) VALUES ('${id('d', 1)}', 'Harbor Tile'), ('${id('d', 2)}', 'Acorn Cabinets');
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly, security_deposit)
      SELECT ('71000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, ('7c000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, ('7d000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'active', '2025-01-01', '2029-12-31', 1000, 1000 FROM generate_series(1, 2) g;
    SELECT gl_post_opening_balance('${E}', '2026-10-01', '[{"account_id":"${A(1)}","debit_cents":1000000},{"account_id":"${A(6)}","credit_cents":1000000}]', 't');
    SELECT gl_confirm_ar_tieout('${E}', 't');`)
  bank = (await ok('/banking/accounts', { entity_id: E, account_id: A(1), name: 'Operating', last4: '4321', opening_date: '2026-09-30', opening_balance: '10000.00' })).id
}
const pay = (n: number, cents: number, method = 'check', lease = 1, date = '2026-11-02') => sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status, idempotency_key) VALUES ('${id('5', n)}', '${L(lease)}', '${date}', ${cents / 100}, '${method}', ${method === 'ach_stripe' ? "'succeeded'" : 'NULL'}, 'p${n}')`)
const charge = (n: number, cents: number, type = 'rent', lease = 1, date = '2026-11-01') => sb.pg.exec(`INSERT INTO charges (id, lease_id, amount, idempotency_key, charge_date, due_date, period_start, period_end, type, source, description) VALUES ('${id('9', n)}', '${L(lease)}', ${cents / 100}, 'c${n}', '${date}', '${date}', '2026-11-01', '2026-11-30', '${type}', 'manual', 'Returned check')`)
const run = async () => { const p = await ok(`/gl/entities/${E}/ar/run`, { through: today() }); return ok(`/gl/entities/${E}/ar/run`, { through: today(), apply: true, expected_plan_hash: p.plan_hash }) }
const onBank = async (date: string, cents: number, description: string, check: string | null = null) => {
  const n = (await sql<{ n: number }>(`SELECT count(*)::int n FROM bank_transactions WHERE bank_account_id = '${bank}' AND removed_at IS NULL`))[0].n
  await sb.pg.query(`SELECT bank_import_statement($1, 'x.csv', 'csv', repeat('a', 64), $2::jsonb, $3, NULL, NULL, NULL, 't')`, [bank, JSON.stringify([{ posted_date: date, amount_cents: cents, description: `${description} ${++lines}`, check_number: check }]), n])
  return (await sql<{ id: string }>(`SELECT id FROM bank_transactions WHERE bank_account_id = '${bank}' AND description = '${description} ${lines}'`))[0].id
}
const work = async () => (await ok(`/banking/accounts/${bank}/suggestions`)) as { lines: { id: string; hint: string | null; suggestion: { item_ids: string[] } | null }[]; open_items: { id: string; source: string; amount_cents: number; description: string }[] }
const items = async () => (await work()).open_items.map((i) => [i.source, i.amount_cents])
const balance = async (n: number, on = today()) => Number((await sql<{ b: string }>(`SELECT gl_account_balance('${E}', '${A(n)}', '${on}') b`))[0].b)
const post = (line: string, account: number, cents: number, extra = {}) => call(`/banking/accounts/${bank}/post`, { transaction_id: line, memo: 'From the bank', lines: [{ account_id: A(account), amount: (cents / 100).toFixed(2) }], ...extra })

describe.each(['accrual', 'cash'] as const)('%s company', (basis) => {
  beforeEach(async () => { await sb.reset(); await company(basis) })

  it('a payment that failed before it was deposited is never offered; one that failed after is offered once, as money out', async () => {
    await pay(1, 100000, 'ach_stripe'); await pay(2, 200000, 'ach_stripe', 2)
    await run()
    const paid = await onBank('2026-11-04', 200000, 'STRIPE TRANSFER')
    const two = (await work()).open_items.find((i) => i.amount_cents === 200000)!
    await ok(`/banking/accounts/${bank}/matches`, { transaction_ids: [paid], item_ids: [two.id] })
    await sb.pg.exec(`UPDATE payments SET stripe_status = 'returned' WHERE id IN ('${id('5', 1)}', '${id('5', 2)}')`)
    await run()
    expect(await items()).toEqual([['undeposited', -200000]])
    const back = await onBank(today(), -200000, 'STRIPE TRANSFER')
    const w = await work()
    expect(w.lines.find((l) => l.id === back)!.suggestion!.item_ids).toEqual([w.open_items[0].id])
    await ok(`/banking/accounts/${bank}/matches`, { transaction_ids: [back], item_ids: [w.open_items[0].id] })
    expect([await balance(1), await balance(3), await items()]).toEqual([1000000, 0, []])
  })

  it('bill payments, transfers, deposit refunds and recurring entries: one candidate each, a void takes both sides away, and none can be posted again', async () => {
    const vendor = (await ok('/vendors', { name: 'Northside Paving', tin_last4: '', tax_classification: 'individual' })).id
    const bill = await ok('/ap/bills', { entity_id: E, vendor_id: vendor, bill_number: 'INV-1', bill_date: '2026-11-01', due_date: '2026-11-30', lines: [{ account_id: A(10), amount: '500.00', property_id: id('b', 1), category: 'maintenance', recoverable: true, tax_box: 'nec' }] })
    await ok(`/ap/bills/${bill.id}/approve`, { version: bill.version, acknowledge_warnings: true })
    const payBill = () => ok('/ap/payments', { entity_id: E, vendor_id: vendor, payment_date: '2026-11-05', method: 'check', reference: '1043', account_id: A(1), amount: '500.00', applications: [{ bill_id: bill.id, amount: '500.00' }] })
    const first = await payBill()
    await ok(`/ap/payments/${first.id}/void`, { reason: 'lost in the mail', date: '2026-11-08' })
    expect(await items()).toEqual([])
    await payBill()
    await ok('/deposits/events', { kind: 'received', id: id('f', 9), lease_id: L(1), event_date: '2026-11-03', amount: '1000.00', account_id: A(1) })
    await ok('/deposits/events', { kind: 'refunded', id: id('f', 1), lease_id: L(1), event_date: '2026-11-06', amount: '300.00', account_id: A(1) })
    await sb.pg.exec(`SELECT gl_post_entry('${E}', '2026-11-07', 'Distribution to members', 'manual', 't', '[{"account_id":"${A(12)}","debit_cents":70000},{"account_id":"${A(1)}","credit_cents":70000}]')`)
    await ok('/close/recurring', { entity_id: E, name: 'Alarm autopay', debit_account_id: A(10), credit_account_id: A(1), monthly: '45.00', total_cap: '90.00', start_month: '2026-11', end_month: '2026-12' })
    const plan = await ok('/close/recurring/run', { month: '2026-11', entity_ids: [E] })
    await ok('/close/recurring/run', { month: '2026-11', entity_ids: [E], apply: true, expected_plan_hash: plan.plan_hash })
    expect((await items()).sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual([['ledger', -70000], ['ledger', -50000], ['ledger', -30000], ['ledger', -4500], ['ledger', 100000]])

    const before = await balance(1)
    for (const [cents, text, check] of [[-50000, 'CHECK 1043', '1043'], [-30000, 'BILL PAY', null], [-70000, 'TRANSFER OUT', null], [-4500, 'ACH DEBIT', null]] as const) {
      const line = await onBank('2026-11-20', cents, text, check)
      // The slip this guards against: "Post it to an account" on a line whose entry is already in the books.
      expect(await post(line, 10, -cents), text).toMatchObject({ status: 409, error: expect.stringContaining('already in the books'), data: { in_books: [{ amount_cents: cents }] } })
      const item = (await work()).open_items.find((i) => i.amount_cents === cents)!
      await ok(`/banking/accounts/${bank}/matches`, { transaction_ids: [line], item_ids: [item.id] })
      expect((await call(`/banking/accounts/${bank}/matches`, { transaction_ids: [line], item_ids: [item.id] })).status).toBe(409)
      expect((await post(line, 10, -cents)).status).toBe(409)
    }
    expect([await balance(1), await items()]).toEqual([before, [['ledger', 100000]]])
    // A second, truly different payment of the same amount can still be posted.
    await sb.pg.exec(`SELECT gl_post_entry('${E}', '2026-11-21', 'Paid City Water', 'manual', 't', '[{"account_id":"${A(10)}","debit_cents":1500},{"account_id":"${A(1)}","credit_cents":1500}]')`)
    const fee = await onBank('2026-11-22', -1500, 'SERVICE CHARGE')
    expect((await post(fee, 10, 1500)).status).toBe(409)
    expect((await post(fee, 10, 1500, { not_in_books: true })).status).toBe(201)
  })

  it('a returned paper check: the tenant owes again, the bank line is explained and income nets to nothing', async () => {
    await charge(1, 100000); await pay(1, 100000)
    await run()
    const dep = await onBank('2026-11-04', 100000, 'DEPOSIT')
    await ok(`/banking/accounts/${bank}/matches`, { transaction_ids: [dep], item_ids: [(await work()).open_items[0].id] })
    const back = await onBank('2026-11-09', -100000, 'RETURNED ITEM')
    const hint = (await work()).lines.find((l) => l.id === back)!.hint
    expect(hint).toMatch(/paper check/)
    // What the hint says to do: a charge for the amount, then this line to the same income account.
    await charge(2, 100000, 'other', 1, '2026-11-09')
    await run()
    expect((await post(back, 8, 100000)).status).toBe(201)
    const owes = async () => Number((await sql<{ b: string }>(`SELECT balance b FROM ar_ledger WHERE lease_id = '${L(1)}'`))[0].b)
    expect([await owes(), await balance(1), await balance(3)]).toEqual([1000, 1000000, 0])
    const income = async () => -(await balance(7)) - (await balance(8))
    expect(await income()).toBe(basis === 'accrual' ? 100000 : 0)
    // The replacement check brings everything back to one month's rent, paid.
    await pay(2, 100000, 'check', 1, '2026-11-12')
    await run()
    expect([await owes(), await income(), await balance(3)]).toEqual([0, 100000, 100000])
  })
})
