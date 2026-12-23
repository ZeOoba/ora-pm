/// <reference types="node" />
// A returned check through the real app on the real schema (every migration, PGlite): one test per reader of payments.
import { ledgerToday } from '../../server/lib/gl'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

// The late-fee job is limited to 10 calls an hour; this file calls it more often.
vi.mock('../../server/lib/rate-limit', () => ({ checkRateLimit: async () => ({ allowed: true, retryAfterMs: 0 }) }))

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ LATE_FEES_ENABLED: 'true' } as never) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); vi.spyOn(console, 'error').mockImplementation(() => {}) })

type J = { status: number; data: any; error?: any; [k: string]: any } // eslint-disable-line @typescript-eslint/no-explicit-any
const call = async (path: string, init?: Parameters<PgliteSupabase['request']>[1]): Promise<J> => {
  const res = await sb.request(path, init)
  return { ...((await res.json()) as J), status: res.status }
}
const sql = async <T = Record<string, unknown>>(q: string) => (await sb.pg.query<T>(q)).rows
const id = (k: string, n: number) => `7${k}000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const E = (n: number) => id('e', n)
const A = (e: number, n: number) => id('a', e * 100 + n)
const L = (e: number, n: number) => id('1', e * 10 + n)
const [BANK, AR, UF, DEP, RENT, OTHER, DUE] = [1, 2, 3, 4, 7, 8, 9]

/** Company n, books from 2026-10-01, three leases. Accounts: 1 bank, 2 AR, 3 undeposited, 4 deposits, 5 prepaid, 6 equity, 7 rent, 8 other, 9 due from tenants. */
async function company(n: number, basis: 'accrual' | 'cash') {
  const types = ['asset', 'asset', 'asset', 'liability', 'liability', 'equity', 'income', 'income', 'asset']
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E(n)}', 'Returned ${n} LLC', '${basis}');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ${types.map((t, i) => `('${A(n, i + 1)}', '${E(n)}', 'Account ${i + 1}', '${t}')`).join(',')};
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ${[['ar', 2], ['undeposited_funds', 3], ['security_deposit', 4], ['prepaid_rent', 5], ['rent', 7], ['other', 8]].map(([r, a]) => `('${E(n)}', '${r}', '${A(n, a as number)}', 't')`).join(',')};
    INSERT INTO properties (id, name, address, city, state, zip, entity_llc, gl_entity_id) VALUES ('${id('b', n)}', 'Returned Park ${n}', '1 Sample Way', 'Sampleton', 'OH', '43001', 'Returned ${n} LLC', '${E(n)}');
    INSERT INTO units (id, property_id, suite, sf) SELECT ('7c000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, '${id('b', n)}', g::text, 1000 FROM generate_series(1, 3) g;
    INSERT INTO tenants (id, name) SELECT ('7d000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, 'Sample Tenant ' || (${n * 10} + g) FROM generate_series(1, 3) g;
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly)
      SELECT ('71000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, ('7c000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, ('7d000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, 'active', '2025-01-01', '2029-12-31', 1000 FROM generate_series(1, 3) g;
    SELECT gl_post_opening_balance('${E(n)}', '2026-10-01', '[{"account_id":"${A(n, 1)}","debit_cents":1000000},{"account_id":"${A(n, 6)}","credit_cents":1000000}]', 't');
    SELECT gl_confirm_ar_tieout('${E(n)}', 't');`)
}
let seq = 0
async function charge(lease: string, date: string, type: string, amount: number, source = 'manual') {
  const { error } = await sb.client.from('charges').insert({ lease_id: lease, amount, idempotency_key: `t${++seq}`, charge_date: date, due_date: date, period_start: `${date.slice(0, 7)}-01`, period_end: date, type, source })
  if (error) throw new Error(error.message)
}
const pay = async (lease: string, date: string, amount: number, over: Record<string, unknown> = {}) => {
  const r = await call('/api/payments', { body: { lease_id: lease, payment_date: date, amount, method: 'check', check_number: '1042', ...over } })
  expect(r.status).toBe(201)
  return r.data.id as string
}
const giveBack = (p: string, returned_on: string, over: Record<string, unknown> = {}) => call(`/api/payments/${p}/return`, { body: { returned_on, reason: 'Insufficient funds', ...over } })
/** Preview and apply a tenant-activity run; then the page's planner and the close's list must both be empty. */
async function run(n: number, through = '2026-11-30'): Promise<J> {
  const plan = await call(`/api/gl/entities/${E(n)}/ar/run`, { body: { through } })
  expect(plan.data.errors).toEqual([])
  const done = await call(`/api/gl/entities/${E(n)}/ar/run`, { body: { through, apply: true, expected_plan_hash: plan.data.plan_hash } })
  if (done.status >= 300) return { ...done, items: plan.data.items }
  expect((await call(`/api/gl/entities/${E(n)}/ar/run`, { body: { through } })).data.items).toEqual([])
  expect(await sql(`SELECT kind, item_date FROM gl_close_ar_pending('${E(n)}', '${through}')`)).toEqual([])
  return { ...done, items: plan.data.items as { kind: string; date: string; source_id: string; cents: number }[] }
}
const bal = async (n: number, acct: number, on = '2026-11-30') => Number((await sql<{ b: string }>(`SELECT gl_account_balance('${E(n)}', '${A(n, acct)}', '${on}') AS b`))[0].b)
const owes = async (lease: string) => Number((await sql<{ b: string }>(`SELECT balance AS b FROM ar_ledger WHERE lease_id = '${lease}'`))[0].b)
const statement = async (lease: string, start: string, end: string) => (await call(`/api/statements/lease/${lease}?start=${start}&end=${end}`)).data.statement

describe('a returned check, accrual', () => {
  it('reopens the balance from the return date everywhere, and changes nothing before it', async () => {
    await company(1, 'accrual')
    const lease = L(1, 1)
    await charge(lease, '2026-10-01', 'rent', 1000)
    const p = await pay(lease, '2026-10-05', 1000)
    const october = await statement(lease, '2026-10-01', '2026-10-31')
    const octoberCash = await call('/api/reports/financials?from=2026-10-01&to=2026-10-31')
    expect(await owes(lease)).toBe(0)

    const before = await call(`/api/payments/${p}/return`)
    expect(before.data).toMatchObject({ amount_cents: 100000, method: 'check', problem: null, earliest: '2026-10-05', deposit_paid_out_cents: 0, accounts: [], company: 'Returned 1 LLC' })
    const done = await giveBack(p, '2026-11-04', { fee: '35.00' })
    expect(done).toMatchObject({ status: 201, data: { returned_on: '2026-11-04', deposit_owed_back: false, fee_charge_id: expect.any(String) } })
    expect(await giveBack(p, '2026-11-05')).toMatchObject({ status: 409, error: expect.stringContaining('already recorded as returned on 2026-11-04') })
    expect((await call(`/api/payments/${p}/return`)).data).toMatchObject({ returned_on: '2026-11-04', problem: expect.stringContaining('Already recorded') })
    expect(await owes(lease)).toBe(1035)
    expect(await sql(`SELECT type, source, amount::float, description, charge_date::text FROM charges WHERE id = '${done.data.fee_charge_id}'`))
      .toEqual([{ type: 'other', source: 'manual', amount: 35, description: 'Returned check fee, check 1042', charge_date: '2026-11-04' }])

    // The ledger: nothing of it had posted yet, so the payment and its return both do.
    const posted = await run(1)
    expect(posted.items.map((i: { kind: string; date: string }) => [i.kind, i.date])).toEqual([['charge', '2026-10-01'], ['payment', '2026-10-05'], ['charge', '2026-11-04'], ['payment_return', '2026-11-04']])
    expect([await bal(1, AR, '2026-10-31'), await bal(1, AR), await bal(1, UF, '2026-10-31'), await bal(1, UF), await bal(1, RENT), await bal(1, OTHER)]).toEqual([0, 103500, 100000, 0, -100000, -3500])
    for (const m of ['2026-10-31', '2026-11-30']) expect(await sql(`SELECT ok, difference_cents::int AS d FROM gl_close_check_tenant_balances('${E(1)}', '${m}')`)).toEqual([{ ok: true, d: 0 }])

    // Statement: October reads as it did; November shows the return and the fee.
    expect(await statement(lease, '2026-10-01', '2026-10-31')).toEqual(october)
    const nov = await statement(lease, '2026-11-01', '2026-11-30')
    expect(nov).toMatchObject({ openingCents: 0, chargesCents: 3500, paymentsCents: 0, returnsCents: 100000, closingCents: 103500 })
    expect(nov.lines.map((l: { kind: string; label: string; balanceCents: number }) => [l.kind, l.label, l.balanceCents])).toEqual([
      ['charge', 'Other charge — Returned check fee, check 1042', 3500], ['payment_return', 'Returned by the bank — check #1042', 103500]])
    expect(nov.aging.d31_60).toBe(100000) // the October rent, not something new

    // Reports: October's cash is unchanged, November's is lower.
    expect((await call('/api/reports/financials?from=2026-10-01&to=2026-10-31')).cash_flow).toEqual(octoberCash.cash_flow)
    const novCash = await call('/api/reports/financials?from=2026-11-01&to=2026-11-30')
    expect(novCash.cash_flow).toMatchObject({ period: { total_cash_in: -1000 }, fytd: { total_cash_in: 0 } })
    const activity = await call('/api/reports/cash-activity?from=2026-11-01&to=2026-11-30')
    expect(activity.data).toEqual([expect.objectContaining({ kind: 'cash_in', amount: -1000, date: '2026-11-04', description: 'Check #1042 returned by the bank' })])
    expect(activity.totals.net).toBe(-1000)

    // Payments list, aging, and what the tenant sees in the portal (never who recorded it, or why).
    expect((await call(`/api/payments?lease_id=${lease}`)).data[0]).toMatchObject({ stripe_status: 'returned', returned_on: '2026-11-04' })
    expect((await call('/api/reports/ar-aging')).data).toEqual([expect.objectContaining({ lease_id: lease, balance: 1035 })])
    const portal = await call(`/api/tenants/${id('d', 11)}/portal-preview`)
    const text = JSON.stringify(portal)
    expect(text).toContain('"returned_on":"2026-11-04"')
    expect(text).toContain('1035')
    expect(text).not.toMatch(/Insufficient funds|admin@example\.com/)
  })

  it('refuses bad requests, unknown admins and database text', async () => {
    await company(1, 'accrual')
    const p = await pay(L(1, 1), '2026-10-05', 10)
    for (const b of [{}, { returned_on: '2026-10-06' }, { returned_on: '2026-02-31', reason: 'x' }, { returned_on: '2026-10-06', reason: ' ' }, { returned_on: '2026-10-06', reason: 'x', fee: 35 }, { returned_on: '2026-10-06', reason: 'x', fee: '0' }, { returned_on: '2026-10-06', reason: 'x', extra: 1 }]) {
      expect((await call(`/api/payments/${p}/return`, { body: b })).status).toBe(422)
    }
    expect(await giveBack(p, '2026-10-04')).toMatchObject({ status: 422, error: expect.stringContaining('when it was received') })
    expect((await giveBack(id('9', 9), '2026-10-06')).status).toBe(404)
    expect((await call(`/api/payments/${id('9', 9)}/return`)).status).toBe(404)
    expect((await call('/api/payments/nope/return')).status).toBe(422)
    expect((await sb.request(`/api/payments/${p}/return`, { body: { returned_on: '2026-10-06', reason: 'x' }, admin: null })).status).toBe(401)
    expect((await sql(`SELECT stripe_status FROM payments WHERE id = '${p}'`))[0].stripe_status).toBeNull()
    expect(await call(`/api/payments/${p}/owe-back`, { body: { account_id: A(1, DUE) } })).toMatchObject({ status: 422, error: expect.stringContaining('has not been returned') })
  })

  it('autopay: the period a returned check paid is unpaid again (the job itself: cron-billing.test.ts)', async () => {
    await company(1, 'accrual')
    const lease = L(1, 1)
    await charge(lease, '2026-11-01', 'rent', 1000, 'auto')
    const p = await pay(lease, '2026-11-02', 1000)
    const reserve = async () => (await sql<{ r: Record<string, unknown> }>(`SELECT reserve_autopay_payment('${lease}', '2026-11-01', '2026-11-30', '2026-11-20', 't') AS r`))[0].r
    expect(await reserve()).toMatchObject({ outcome: 'nothing_due', period_paid_cents: 100000 })
    await giveBack(p, '2026-11-10')
    expect(await reserve()).toMatchObject({ outcome: 'reserved', period_paid_cents: 0, amount_cents: 100000 })
  })

  it('delinquency: a returned check makes the old charge overdue again, once the grace window since the return has passed', async () => {
    await company(1, 'accrual')
    await charge(L(1, 1), day(45), 'rent', 1000)
    const p = await pay(L(1, 1), day(40), 1000)
    await feedIsLive()
    expect(await lateFeeJob()).toMatchObject({ delinquent_count: 0, late_fees_posted: 0, payments_feed_absent: false })
    await giveBack(p, day(30))
    expect(await lateFeeJob()).toMatchObject({ delinquent_count: 1, late_fees_posted: 1 })
  })
})

const day = (n: number) => new Date(Date.parse(`${ledgerToday()}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10)
/** Another lease pays its own charge, so the late-fee job sees a live payments feed. */
const feedIsLive = async () => { await charge(L(1, 2), day(45), 'rent', 10); await pay(L(1, 2), day(1), 10) }
type Job = { delinquent_count: number; payments_feed_absent: boolean; late_fees_posted: number; email: { body: string } | null; error?: string }
const lateFeeJob = async () => (await sb.request('/api/cron/delinquency-check', { method: 'POST', admin: null, headers: { Authorization: 'Bearer local-cron-secret' } })).json() as Promise<Job>

describe('a late fee after a returned payment: the grace window restarts on the return date', () => {
  const NONE = { delinquent_count: 0, late_fees_posted: 0 }, FEE = { delinquent_count: 1, late_fees_posted: 1 }
  const lateFees = async () => Number((await sql<{ n: string }>(`SELECT count(*) AS n FROM charges WHERE type = 'late_fee' AND lease_id = '${L(1, 1)}'`))[0].n)
  /** Old rent of 1,000 paid by a check. */
  async function setUp(payAmount = 1000) {
    await company(1, 'accrual')
    await charge(L(1, 1), day(75), 'rent', 1000)
    const p = await pay(L(1, 1), day(50), payAmount)
    await feedIsLive()
    return p
  }

  it.each([[2, NONE], [29, NONE], [30, FEE], [40, FEE]])('returned %i days ago', async (n, want) => {
    await giveBack(await setUp(), day(n))
    expect(await lateFeeJob()).toMatchObject(want)
    expect(await lateFees()).toBe(want.late_fees_posted)
  })

  it('does not list the lease while it only owes what the bank sent back, as for a recent balance forward', async () => {
    await giveBack(await setUp(), day(2))
    expect((await lateFeeJob()).email).toBeNull()
  })

  it('other rent that was overdue anyway still draws the fee, and the digest shows the whole balance', async () => {
    const p = await setUp()
    await charge(L(1, 1), day(60), 'rent', 300)
    await giveBack(p, day(2))
    const job = await lateFeeJob()
    expect(job).toMatchObject(FEE)
    expect(job.email!.body).toContain('$1350.00')
    expect(await lateFeeJob()).toMatchObject({ delinquent_count: 1, late_fees_posted: 0 }) // still listed, one fee
    expect(await lateFees()).toBe(1)
  })

  it('a check that paid only part of the rent protects only its own amount', async () => {
    await giveBack(await setUp(400), day(2)) // 600 was never paid
    expect(await lateFeeJob()).toMatchObject(FEE)
  })

  it('a check that also covered rent not yet overdue: nothing is counted twice', async () => {
    const p = await setUp(1500)
    await charge(L(1, 1), day(10), 'rent', 500)
    await giveBack(p, day(2))
    expect(await owes(L(1, 1))).toBe(1500)
    expect(await lateFeeJob()).toMatchObject(NONE)
  })

  it('a late fee charged before the payment: no second one in its month, and an old unpaid one still draws the next', async () => {
    const p = await setUp()
    await charge(L(1, 1), day(0), 'late_fee', 50, 'auto')
    await giveBack(p, day(35)) // the window has passed: overdue again
    expect(await lateFeeJob()).toMatchObject({ delinquent_count: 1, late_fees_posted: 0 })
    await sb.reset()
    const q = await setUp()
    await charge(L(1, 1), day(45), 'late_fee', 50, 'auto') // last period's fee, never paid
    await giveBack(q, day(2))
    expect(await lateFeeJob()).toMatchObject(FEE)
  })

  describe('paid again', () => {
    it('in full: the return protects nothing any more, so other overdue rent draws the fee', async () => {
      const p = await setUp()
      await charge(L(1, 1), day(60), 'rent', 300)
      await giveBack(p, day(10), { fee: '35.00' })
      await pay(L(1, 1), day(8), 1035, { check_number: '1043' }) // the rent and the bank's fee together
      expect(await owes(L(1, 1))).toBe(300)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
    it('in full, nothing else owed: no fee', async () => {
      await giveBack(await setUp(), day(10))
      await pay(L(1, 1), day(10), 1000, { check_number: '1043' }) // the same day counts as after
      expect(await owes(L(1, 1))).toBe(0)
      expect(await lateFeeJob()).toMatchObject(NONE)
    })
    it('in part: the rest keeps its window', async () => {
      await giveBack(await setUp(), day(10))
      await pay(L(1, 1), day(8), 400, { check_number: '1043' })
      expect(await lateFeeJob()).toMatchObject(NONE)
      await charge(L(1, 1), day(31), 'rent', 1)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
    it('the return was recorded by mistake and the payment entered again on that date: as if it never happened', async () => {
      const p = await setUp()
      await charge(L(1, 1), day(60), 'rent', 300)
      await giveBack(p, day(2)); await pay(L(1, 1), day(2), 1000)
      expect(await owes(L(1, 1))).toBe(300)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
  })

  describe('two returns on one lease', () => {
    it('two different checks: each amount has its own window', async () => {
      const p = await setUp()
      await charge(L(1, 1), day(60), 'rent', 700)
      const q = await pay(L(1, 1), day(49), 700)
      await giveBack(p, day(5)); await giveBack(q, day(3))
      expect(await lateFeeJob()).toMatchObject(NONE)
    })
    it('one of them past its window: the fee is due', async () => {
      const p = await setUp()
      await charge(L(1, 1), day(60), 'rent', 700)
      const q = await pay(L(1, 1), day(49), 700)
      await giveBack(p, day(35)); await giveBack(q, day(3))
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
    it('the replacement check is returned too: the rent is protected once, not twice', async () => {
      const p = await setUp()
      await giveBack(p, day(12))
      const q = await pay(L(1, 1), day(10), 1000, { check_number: '1043' })
      await giveBack(q, day(5))
      expect(await lateFeeJob()).toMatchObject(NONE)
      await charge(L(1, 1), day(60), 'rent', 300)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
  })

  describe('bouncing again does not restart the window', () => {
    it.each([[29, 1, NONE], [30, 1, FEE], [40, 1, FEE], [29, 19, NONE]])('first returned %i days ago, its replacement %i days ago', async (one, two, want) => {
      await giveBack(await setUp(), day(one))
      await giveBack(await pay(L(1, 1), day(one), 1000, { check_number: '1043' }), day(two))
      expect(await owes(L(1, 1))).toBe(1000)
      expect(await lateFeeJob()).toMatchObject(want)
    })
    it('five bounces 29 days apart: the fee is due', async () => {
      await company(1, 'accrual')
      await charge(L(1, 1), day(150), 'rent', 1000)
      await feedIsLive()
      for (const n of [118, 89, 60, 31, 2]) await giveBack(await pay(L(1, 1), day(n + 5), 1000, { check_number: `${n}` }), day(n))
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
    it('a larger replacement: what had paid other rent has its own window, the bounced rent does not', async () => {
      const p = await setUp()
      await charge(L(1, 1), day(60), 'rent', 500)
      await giveBack(p, day(33))
      await giveBack(await pay(L(1, 1), day(32), 1500, { check_number: '1043' }), day(3))
      expect(await lateFeeJob()).toMatchObject(FEE)
      await pay(L(1, 1), day(1), 1000, { check_number: '1044' }) // the bounced rent for good; 500 is left, 3 days old
      await sb.pg.exec(`DELETE FROM charges WHERE type = 'late_fee'`)
      expect(await lateFeeJob()).toMatchObject(NONE)
    })
    it('ever larger checks for the same rent do not restart it', async () => {
      await giveBack(await setUp(), day(40))
      await giveBack(await pay(L(1, 1), day(38), 2000, { check_number: '1043' }), day(20))
      await giveBack(await pay(L(1, 1), day(18), 3000, { check_number: '1044' }), day(3))
      expect(await owes(L(1, 1))).toBe(1000)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
    it('spare checks handed in before the last one bounced do not restart it', async () => {
      await giveBack(await setUp(), day(40))
      const a = await pay(L(1, 1), day(39), 1000, { check_number: '1043' }), b = await pay(L(1, 1), day(38), 1000, { check_number: '1044' })
      await giveBack(a, day(34)); await giveBack(b, day(3))
      expect(await owes(L(1, 1))).toBe(1000)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
    it('a replacement handed in before the first check\'s return date keeps the first date too', async () => {
      const p = await setUp()
      const q = await pay(L(1, 1), day(41), 1000, { check_number: '1043' })
      await giveBack(p, day(40)); await giveBack(q, day(3))
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
    it('a check that also overpaid: rent billed later, when its own check bounces, still has its own window', async () => {
      const p = await setUp(2000)
      await charge(L(1, 1), day(40), 'rent', 1000) // billed after the first check came back
      await giveBack(p, day(45))
      await pay(L(1, 1), day(44), 1000, { check_number: '1043' })
      await giveBack(await pay(L(1, 1), day(39), 1000, { check_number: '1044' }), day(3))
      expect(await lateFeeJob()).toMatchObject(NONE)
    })
    describe('with a balance forward from QuickBooks', () => {
      /** The rent of 1,000 is billed in the app (or only in QuickBooks), and QuickBooks says 1,000 is owed 60 days ago. */
      async function forward(billed: number) {
        await company(1, 'accrual')
        if (billed) await charge(L(1, 1), day(90), 'rent', billed)
        await feedIsLive()
        // As the owner: this company is already tied out, and only the job's arithmetic matters here.
        await sb.pg.exec(`SET session_replication_role = replica; INSERT INTO balance_forwards (lease_id, as_of, qb_balance, app_balance, amount, created_by) VALUES ('${L(1, 1)}', '${day(60)}', 1000, ${billed}, ${1000 - billed}, 't'); SET session_replication_role = DEFAULT;`)
        expect(await owes(L(1, 1))).toBe(1000)
      }
      it.each([['a charge', 0], ['a credit', 5000]])('%s: the bounced payment has its window once', async (_, billed) => {
        await forward(billed)
        await giveBack(await pay(L(1, 1), day(50), 1000), day(20))
        expect(await lateFeeJob()).toMatchObject(NONE)
        await sb.reset()
        await forward(billed)
        await giveBack(await pay(L(1, 1), day(50), 1000), day(40))
        await giveBack(await pay(L(1, 1), day(38), 2000, { check_number: '1043' }), day(3))
        expect(await lateFeeJob()).toMatchObject(FEE)
      })
    })
    it('next month\'s check bounces after this month\'s was paid for good: its own window', async () => {
      const p = await setUp()
      await charge(L(1, 1), day(45), 'rent', 1000)
      await giveBack(p, day(44)); await pay(L(1, 1), day(43), 1000, { check_number: '1043' })
      await giveBack(await pay(L(1, 1), day(42), 1000, { check_number: '1044' }), day(3))
      expect(await lateFeeJob()).toMatchObject(NONE)
    })
  })

  // The job reads the balance, then the payments. Something recorded between the two reads must not look like overdue rent.
  it.each([
    ['/ar_ledger?', 'the tenant pays again'],
    ['returned_on.gt.', 'the tenant pays again, a moment later'],
  ])('while the job runs (after %s), %s: no fee', async (after) => {
    await giveBack(await setUp(), day(2))
    const real = globalThis.fetch
    let paid = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init)
      if (!paid && String(input instanceof Request ? input.url : input).includes(after)) {
        paid = true
        await pay(L(1, 1), day(0), 1000, { check_number: '1043' })
      }
      return res
    }) as typeof fetch
    try { expect(await lateFeeJob()).toMatchObject(NONE) } finally { globalThis.fetch = real }
    expect(paid).toBe(true)
    expect(await owes(L(1, 1))).toBe(0)
  })

  // Each change is written through the payments row, so 0032's trigger writes the history. Only the clock of 0028's
  // stamp is set by hand.
  describe('an online (ACH) payment', () => {
    /** Statuses in order, each with the day it happened (or an exact time). The first one is the insert. */
    async function ach(lease: string, on: string, amount: number, changes: [string, string][]) {
      const at = (d: string) => (d.length === 10 ? `${d}T18:00:00Z` : d)
      await sb.pg.exec('ALTER TABLE payments DISABLE TRIGGER payments_status_changed_at')
      try {
        const [first, ...rest] = changes
        const pid = (await sql<{ id: string }>(`INSERT INTO payments (lease_id, payment_date, amount, method, stripe_status, status_changed_at) VALUES ('${lease}', '${on}', ${amount}, 'ach_stripe', '${first[0]}', '${at(first[1])}') RETURNING id`))[0].id
        for (const [status, d] of rest) await sb.pg.exec(`UPDATE payments SET stripe_status = '${status}', status_changed_at = '${at(d)}' WHERE id = '${pid}'`)
        return pid
      } finally { await sb.pg.exec('ALTER TABLE payments ENABLE TRIGGER payments_status_changed_at') }
    }
    async function setUpAch(changes: [string, string][]) {
      await company(1, 'accrual')
      await charge(L(1, 1), day(75), 'rent', 1000)
      await feedIsLive()
      return ach(L(1, 1), day(60), 1000, changes)
    }
    const cleared: [string, string][] = [['processing', day(60)], ['succeeded', day(56)]]

    it.each([[2, NONE], [29, NONE], [31, FEE]])('cleared, then returned %i days ago', async (n, want) => {
      await setUpAch(cleared)
      expect(await lateFeeJob()).toMatchObject(NONE)
      await sb.reset()
      await setUpAch([...cleared, ['returned', day(n)]])
      expect(await owes(L(1, 1))).toBe(1000)
      expect(await lateFeeJob()).toMatchObject(want)
    })

    it('cleared and returned through the app\'s own update, dated by the database', async () => {
      const p = await setUpAch(cleared)
      const { error } = await sb.client.from('payments').update({ stripe_status: 'returned' }).eq('id', p)
      expect(error).toBeNull()
      expect(await lateFeeJob()).toMatchObject(NONE)
    })

    it.each(['returned', 'failed', 'disputed'])('never cleared, then %s: no window', async (status) => {
      await setUpAch([['processing', day(6)], [status, day(3)]])
      expect(await lateFeeJob()).toMatchObject(FEE)
    })

    it('known only from the first copy of the history, which cannot show that it cleared: no window', async () => {
      await setUpAch([['returned', day(3)]])
      await sb.pg.exec('SET session_replication_role = replica; UPDATE payment_status_history SET backfilled = true; SET session_replication_role = DEFAULT;')
      expect(await lateFeeJob()).toMatchObject(FEE)
    })
    it('copied while it read succeeded, then returned: it had cleared', async () => {
      await setUpAch([['succeeded', day(50)], ['returned', day(3)]])
      await sb.pg.exec(`SET session_replication_role = replica; UPDATE payment_status_history SET backfilled = true, changed_at = '-infinity' WHERE stripe_status = 'succeeded'; SET session_replication_role = DEFAULT;`)
      expect(await lateFeeJob()).toMatchObject(NONE)
    })

    it('disputed: protected from the dispute; won: the money is back and protects nothing', async () => {
      const p = await setUpAch([...cleared, ['disputed', day(5)]])
      expect(await owes(L(1, 1))).toBe(1000)
      expect(await lateFeeJob()).toMatchObject(NONE)
      await sb.client.from('payments').update({ stripe_status: 'succeeded' }).eq('id', p)
      expect(await owes(L(1, 1))).toBe(0)
      expect(await lateFeeJob()).toMatchObject(NONE)
      await charge(L(1, 1), day(60), 'rent', 300)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })

    it.each([[20, 2, NONE], [35, 2, FEE]])('disputed %i days ago and lost %i days ago: the window runs from the dispute', async (disputed, lost, want) => {
      await setUpAch([...cleared, ['disputed', day(disputed)], ['failed', day(lost)]])
      expect(await lateFeeJob()).toMatchObject(want)
    })

    it('won once, then returned: the window runs from the later return, for the amount once', async () => {
      await setUpAch([...cleared, ['disputed', day(40)], ['succeeded', day(35)], ['returned', day(3)]])
      expect(await lateFeeJob()).toMatchObject(NONE)
      await charge(L(1, 1), day(60), 'rent', 300)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })

    it('two changes on one day, even at the same instant, are read in the order they were made', async () => {
      const t = `${day(3)}T18:00:00Z`
      await setUpAch([...cleared, ['disputed', t], ['succeeded', t]])
      await charge(L(1, 1), day(60), 'rent', 300)
      expect(await lateFeeJob()).toMatchObject(FEE)
      await sb.reset()
      await setUpAch([['processing', t], ['succeeded', t], ['returned', t]])
      expect(await lateFeeJob()).toMatchObject(NONE)
    })

    it('the date is the Central one: an evening return belongs to the day before the UTC date', async () => {
      await setUpAch([...cleared, ['returned', `${day(29)}T04:00:00Z`]]) // 10 or 11 pm Central, 30 days ago
      expect(await lateFeeJob()).toMatchObject(FEE)
    })

    it('an online payment and a check returned on one lease: each amount once', async () => {
      const p = await setUp()
      await charge(L(1, 1), day(60), 'rent', 700)
      await ach(L(1, 1), day(49), 700, [['processing', day(49)], ['succeeded', day(45)], ['returned', day(4)]])
      await giveBack(p, day(6))
      expect(await owes(L(1, 1))).toBe(1700)
      expect(await lateFeeJob()).toMatchObject(NONE)
      await charge(L(1, 1), day(60), 'rent', 1)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })

    it('a check replaced by an online payment that was returned too: the first date stays', async () => {
      const p = await setUp()
      await giveBack(p, day(33))
      await ach(L(1, 1), day(32), 1000, [['processing', day(32)], ['succeeded', day(28)], ['returned', day(4)]])
      expect(await lateFeeJob()).toMatchObject(FEE)
    })

    it('an online replacement that was itself returned: the rent is protected once', async () => {
      const p = await setUp()
      await giveBack(p, day(20))
      await ach(L(1, 1), day(18), 1000, [['processing', day(18)], ['succeeded', day(14)], ['returned', day(4)]])
      expect(await lateFeeJob()).toMatchObject(NONE)
      await charge(L(1, 1), day(60), 'rent', 300)
      expect(await lateFeeJob()).toMatchObject(FEE)
    })

    it.each([
      ['/ar_ledger?', 'paid again'], ['returned_on.gt.', 'paid again'], ['voided_at=is.null&order=id.asc', 'paid again'], ['/payment_status_history?', 'paid again'],
      ['/ar_ledger?', 'dispute won'], ['returned_on.gt.', 'dispute won'], ['order=id.asc&limit', 'dispute won'], ['/payment_status_history?', 'dispute won'],
      ['/ar_ledger?', 'returned'],
    ])('while the job runs (after %s): %s, no fee', async (after, what) => {
      const p = await setUpAch(what === 'returned' ? cleared : [...cleared, ['disputed', day(2)]])
      if (what === 'returned') await charge(L(1, 1), day(2), 'other', 5) // a small balance, so that the job looks at the lease
      const real = globalThis.fetch
      let done = false
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await real(input, init)
        if (!done && decodeURIComponent(String(input instanceof Request ? input.url : input)).includes(after)) {
          done = true
          if (what === 'paid again') await pay(L(1, 1), day(0), 1000)
          else await sb.client.from('payments').update({ stripe_status: what === 'returned' ? 'returned' : 'succeeded' }).eq('id', p)
        }
        return res
      }) as typeof fetch
      try { expect(await lateFeeJob()).toMatchObject(NONE) } finally { globalThis.fetch = real }
      expect(done).toBe(true)
    })

    it('reads the history only for a lease with such a payment', async () => {
      const real = globalThis.fetch
      const reads: string[] = []
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => { const u = String(input instanceof Request ? input.url : input); if (u.includes('/payment_status_history?')) reads.push(u); return real(input, init) }) as typeof fetch
      try {
        await giveBack(await setUp(), day(2))
        await lateFeeJob()
        expect(reads).toEqual([])
        const p = await ach(L(1, 3), day(40), 5, [['succeeded', day(40)], ['returned', day(2)]])
        await charge(L(1, 3), day(50), 'rent', 5)
        await lateFeeJob()
        expect(reads).toHaveLength(1)
        expect(reads[0]).toContain(p)
      } finally { globalThis.fetch = real }
    })

    it('a tenant with 1,000 failed attempts does not stop the run for everyone else', async () => {
      await setUpAch([...cleared, ['returned', day(2)]])
      await sb.pg.exec(`INSERT INTO payments (lease_id, payment_date, amount, method, stripe_status) SELECT '${L(1, 1)}', '${day(1)}', 1, 'ach_stripe', 'failed' FROM generate_series(1, 1000)`)
      await charge(L(1, 3), day(75), 'rent', 1000)
      expect(await lateFeeJob()).toMatchObject(FEE)
      expect(await lateFees()).toBe(0) // the fee is the other lease's: this one is still inside its window
    })

    it.each(['an error', 'no rows'])('%s from the history stops the run before any fee', async (kind) => {
      await setUpAch([...cleared, ['returned', day(2)]])
      await charge(L(1, 3), day(75), 'rent', 1000) // overdue: would draw a fee
      const real = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input instanceof Request ? input.url : input).includes('/payment_status_history?')) return real(input, init)
        return kind === 'no rows' ? Response.json([]) : Response.json({ message: 'boom' }, { status: 400 })
      }) as typeof fetch
      try { expect(await lateFeeJob()).toEqual({ error: 'Failed to read returned payments; no late fees posted' }) } finally { globalThis.fetch = real }
      expect(await sql(`SELECT id FROM charges WHERE type = 'late_fee'`)).toEqual([])
    })
  })

  it.each([['/payments?', 'returned_on.gt.'], ['/payments?', 'order=id.asc'], ['/charges?', 'order=id.asc'], ['/ar_ledger?', 'lease_id=in.']])('a failed read of returned payments (%s, %s) stops the run before any fee', async (path, part) => {
    await giveBack(await setUp(), day(2))
    await charge(L(1, 3), day(75), 'rent', 1000) // overdue: would draw a fee
    const real = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      return url.includes(path) && url.includes(part) ? new Response(JSON.stringify({ message: 'boom' }), { status: 400, headers: { 'Content-Type': 'application/json' } }) : real(input, init)
    }) as typeof fetch
    try {
      const res = await sb.request('/api/cron/delinquency-check', { method: 'POST', admin: null, headers: { Authorization: 'Bearer local-cron-secret' } })
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'Failed to read returned payments; no late fees posted' })
    } finally { globalThis.fetch = real }
    expect(await sql(`SELECT id FROM charges WHERE type = 'late_fee'`)).toEqual([])
  })
})

describe('found in review', () => {
  it('a fee for a return found weeks later draws no late fee from a tenant who has paid the rent again', async () => {
    await company(1, 'accrual')
    await charge(L(1, 1), day(45), 'rent', 1000)
    const p = await pay(L(1, 1), day(44), 1000)
    await pay(L(1, 1), day(38), 1000, { check_number: '1043' })
    expect((await giveBack(p, day(40), { fee: '35.00' })).status).toBe(201)
    expect(await owes(L(1, 1))).toBe(35)
    expect(await lateFeeJob()).toMatchObject({ payments_feed_absent: false, delinquent_count: 0, late_fees_posted: 0 })
  })

  it('the wrong check was picked: recorded again, the tenant owes nothing and the pair clears with the next deposit', async () => {
    await company(1, 'accrual')
    await charge(L(1, 1), '2026-11-01', 'rent', 200)
    const wrong = await pay(L(1, 1), '2026-11-03', 200)
    const acct = (await call('/api/banking/accounts', { body: { entity_id: E(1), account_id: A(1, BANK), name: 'Operating', last4: '4321', opening_date: '2026-10-31', opening_balance: '10,000.00' } })).data.id as string
    const file = { text: 'Date,Description,Amount\n11/04/2026,REMOTE DEPOSIT,200.00\n11/21/2026,REMOTE DEPOSIT,55.00\n11/22/2026,SERVICE FEE,-1.00', file_name: 'nov.csv' }
    const plan = await call(`/api/banking/accounts/${acct}/import`, { body: file })
    expect(plan.data.errors).toEqual([])
    expect((await call(`/api/banking/accounts/${acct}/import`, { body: { ...file, apply: true, expected_plan_hash: plan.data.plan_hash } })).status).toBe(201)
    type List = { lines: { id: string; amount_cents: number }[]; open_items: { id: string; amount_cents: number }[] }
    const work = async () => (await call(`/api/banking/accounts/${acct}/suggestions`)).data as List
    const matchAll = async (cents: number) => {
      const w = await work()
      return call(`/api/banking/accounts/${acct}/matches`, { body: { transaction_ids: [w.lines.find((l) => l.amount_cents === cents)!.id], item_ids: w.open_items.map((i) => i.id) } })
    }
    await run(1)
    expect(await matchAll(20000)).toMatchObject({ status: 201 })
    await giveBack(wrong, '2026-11-10')
    await pay(L(1, 1), '2026-11-10', 200)
    await pay(L(1, 2), '2026-11-20', 55, { check_number: '9' })
    await run(1)
    expect(await owes(L(1, 1))).toBe(0)
    expect((await statement(L(1, 1), '2026-11-01', '2026-11-30')).closingCents).toBe(0)
    expect((await work()).open_items.map((i) => i.amount_cents).sort((a, b) => a - b)).toEqual([-20000, 5500, 20000])
    expect(await matchAll(5500)).toMatchObject({ status: 201 })
    expect((await work()).open_items).toEqual([])
    expect([await bal(1, UF), await bal(1, BANK)]).toEqual([0, 1000000 + 25500])
    expect(await sql(`SELECT ok FROM gl_close_check_undeposited_funds('${E(1)}', '2026-11-30')`)).toEqual([{ ok: true }])
  })
})

describe('the balance brought over from QuickBooks', () => {
  it('counts a check until its return, in the preview and in the database', async () => {
    await sb.pg.exec(`
      INSERT INTO properties (id, name, address, city, state, zip, entity_llc) VALUES ('${id('b', 8)}', 'Forward Park', '1 Sample Way', 'Sampleton', 'OH', '43001', 'Forward LLC');
      INSERT INTO units (id, property_id, suite, sf) VALUES ('${id('c', 81)}', '${id('b', 8)}', 'A', 10);
      INSERT INTO tenants (id, name) VALUES ('${id('d', 81)}', 'Pool Supply Co');
      INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly) VALUES ('${L(8, 1)}', '${id('c', 81)}', '${id('d', 81)}', 'active', '2025-01-01', '2029-12-31', 1000);`)
    await charge(L(8, 1), '2026-10-01', 'rent', 2000)
    const kept = await pay(L(8, 1), '2026-10-05', 700)
    const gone = await pay(L(8, 1), '2026-10-06', 300)
    await giveBack(kept, '2026-11-20') // after the cut-off: still paid on Nov 12
    await giveBack(gone, '2026-10-09') // before it
    const csv = [',Forward LLC', ',A/R Aging Summary', ',"As of November 12, 2026"', '', ',,Current,1 - 30,31 - 60,61 - 90,> 90,TOTAL',
      'Pool Supply Co,,0.00,0.00,0.00,0.00,"1,500.00","1,500.00"', 'TOTAL,,0.00,0.00,0.00,0.00,"1,500.00","1,500.00"'].join('\r\n')
    const plan = await call('/api/balance-forwards/plan', { body: { llc: 'Forward LLC', as_of: '2026-11-12', csv } })
    expect(plan.data.rows).toEqual([expect.objectContaining({ app_cents: 130000, adjustment_cents: 20000 })])
    const done = await call('/api/balance-forwards/plan', { body: { llc: 'Forward LLC', as_of: '2026-11-12', csv, file_name: 'a.csv', apply: true, expected_plan_hash: plan.data.plan_hash } })
    expect(done.status).toBeLessThan(300)
    expect(await owes(L(8, 1))).toBe(2200) // 1,500 in QuickBooks on Nov 12, plus the 700 that came back
  })
})

describe('a returned check at the bank', () => {
  it('is found from the bank line, then matched, with the deposit it came in', async () => {
    await company(1, 'accrual')
    await charge(L(1, 1), '2026-11-01', 'rent', 200); await charge(L(1, 2), '2026-11-01', 'rent', 300)
    const bad = await pay(L(1, 1), '2026-11-03', 200)
    await pay(L(1, 2), '2026-11-03', 300, { check_number: '77' })
    await pay(L(1, 3), '2026-11-20', 200) // received after the bank line: not a candidate
    const acct = (await call('/api/banking/accounts', { body: { entity_id: E(1), account_id: A(1, BANK), name: 'Operating', last4: '4321', opening_date: '2026-10-31', opening_balance: '10,000.00' } })).data.id as string
    const file = { text: 'Date,Description,Amount\n11/04/2026,REMOTE DEPOSIT,500.00\n11/06/2026,RETURNED DEPOSITED ITEM,-200.00', file_name: 'nov.csv' }
    const plan = await call(`/api/banking/accounts/${acct}/import`, { body: file })
    expect(plan.data.errors).toEqual([])
    expect((await call(`/api/banking/accounts/${acct}/import`, { body: { ...file, apply: true, expected_plan_hash: plan.data.plan_hash } })).status).toBe(201)
    const lines = async () => (await call(`/api/banking/accounts/${acct}/suggestions`)).data.lines as { id: string; amount_cents: number; hint: string | null; suggestion: { transaction_ids: string[]; item_ids: string[]; certain: boolean } | null }[]
    const back = (await lines()).find((l) => l.amount_cents === -20000)!
    expect(back.hint).toContain('A tenant payment came back')
    expect(back.hint).not.toContain('add an "other" charge')
    const found = await call(`/api/payments/returnable?bank_transaction_id=${back.id}`)
    expect(found.data).toEqual({ returned_on: '2026-11-06', payments: [{ id: bad, payment_date: '2026-11-03', amount_cents: 20000, method: 'check', check_number: '1042', tenant: 'Sample Tenant 11', property: 'Returned Park 1', suite: '1' }] })
    expect((await call('/api/payments/returnable?bank_transaction_id=x')).status).toBe(422)

    expect((await giveBack(bad, '2026-11-06')).status).toBe(201)
    expect((await call(`/api/payments/returnable?bank_transaction_id=${back.id}`)).data.payments).toEqual([])
    await run(1)
    for (const cents of [50000, -20000]) {
      const s = (await lines()).find((l) => l.amount_cents === cents)!.suggestion!
      expect(s.item_ids).toHaveLength(cents > 0 ? 2 : 1)
      expect((await call(`/api/banking/accounts/${acct}/matches`, { body: { transaction_ids: s.transaction_ids, item_ids: s.item_ids } })).status).toBe(201)
    }
    expect(await bal(1, UF)).toBe(20000) // only the later check
    expect(await bal(1, BANK)).toBe(1000000 + 30000)
  })
})

describe('a returned check, cash basis', () => {
  it('a refunded deposit: the page asks, the tenant owes it back, and pays it back', async () => {
    await company(2, 'cash')
    const lease = L(2, 1)
    await charge(lease, '2026-11-01', 'security_deposit', 1000); await charge(lease, '2026-11-01', 'rent', 500)
    const p = await pay(lease, '2026-11-02', 1500)
    await run(2)
    expect((await call('/api/deposits/events', { body: { kind: 'refunded', id: id('f', 1), lease_id: lease, event_date: '2026-11-10', amount: '1000.00', account_id: A(2, BANK) } })).status).toBe(201)

    const ask = await call(`/api/payments/${p}/return`)
    expect(ask.data).toMatchObject({ deposit_paid_out_cents: 100000, deposit_short_cents: 100000, deposit_used_cents: 0, problem: null })
    expect(ask.data.accounts.map((a: { id: string }) => a.id)).toEqual([A(2, BANK), A(2, DUE)]) // no bank account is set up here
    expect(await giveBack(p, '2026-11-12')).toMatchObject({ status: 422, error: expect.stringContaining('Choose the account') })
    expect(await owes(lease)).toBe(0) // refused as a whole
    expect((await giveBack(p, '2026-11-12', { owe_back_account_id: A(2, DUE) })).status).toBe(201)
    await run(2)
    expect([await bal(2, DEP), await bal(2, DUE), await bal(2, RENT), await bal(2, UF)]).toEqual([0, 100000, 0, 0])
    expect(await owes(lease)).toBe(1500)
    const one = await call(`/api/deposits/leases/${lease}`)
    expect(one.data.movements.map((m: { what: string }) => m.what)).toContain('owed_back')
    expect(one.data.movements.at(-1).balance_cents).toBe(0)
    await pay(lease, '2026-11-20', 1500, { check_number: '1043' })
    await run(2)
    expect([await bal(2, DEP), await bal(2, DUE), await bal(2, RENT)]).toEqual([0, 0, -50000])
    expect(await sql(`SELECT ok FROM close_check_deposits('${E(2)}', '2026-11-30')`)).toEqual([{ ok: true }])
  })

  it('an online payment that failed after the refund: the run stops, says where to go, and the decision clears it', async () => {
    await company(2, 'cash')
    const lease = L(2, 1)
    await charge(lease, '2026-11-01', 'security_deposit', 1000)
    await sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status) VALUES ('${id('5', 1)}', '${lease}', '2026-11-02', 1000, 'ach_stripe', 'succeeded')`)
    await run(2)
    await call('/api/deposits/events', { body: { kind: 'refunded', id: id('f', 2), lease_id: lease, event_date: '2026-11-10', amount: '1000.00', account_id: A(2, BANK) } })
    await sb.pg.exec(`UPDATE payments SET stripe_status = 'returned' WHERE id = '${id('5', 1)}'`)
    const today = (await sql<{ d: string }>('SELECT gl_today()::text AS d'))[0].d
    expect(await run(2, today)).toMatchObject({ status: 422, error: expect.stringContaining('under Payments and record that the tenant owes the deposit back') })
    expect(await giveBack(id('5', 1), today)).toMatchObject({ status: 422, error: expect.stringContaining('online payment') })
    expect((await call(`/api/payments/${id('5', 1)}/owe-back`, { body: { account_id: A(2, DUE) } })).status).toBe(201)
    expect((await call(`/api/payments/${id('5', 1)}/owe-back`, { body: { account_id: A(2, DUE) } })).status).toBe(409)
    expect((await run(2, today)).status).toBe(201)
    expect(await bal(2, DUE, today)).toBe(100000)
  })
})

describe('random months, both bases', () => {
  it.each(['accrual', 'cash'] as const)('%s: the planner, the database and a plain replay agree', async (basis) => {
    await company(3, basis)
    let s = basis === 'cash' ? 7 : 11
    const rnd = (n: number) => { s = (s * 48271) % 2147483647; return s % n }
    const day = (n: number) => `2026-${n < 31 ? '10' : '11'}-${String(n < 31 ? n + 1 : n - 30).padStart(2, '0')}`
    const live: { id: string; lease: string; day: number; amount: number }[] = []
    const want = { rows: [] as { lease: string; day: number; cents: number }[] }
    for (let i = 0; i < 60; i++) {
      const lease = L(3, 1 + rnd(3)), d = rnd(50), amount = 1 + rnd(900), k = rnd(10)
      if (k < 4) { await charge(lease, day(d), rnd(3) ? 'rent' : 'security_deposit', amount); want.rows.push({ lease, day: d, cents: amount * 100 }) }
      else if (k < 7) { live.push({ id: await pay(lease, day(d), amount, { method: ['check', 'wire', 'other'][rnd(3)] }), lease, day: d, amount }); want.rows.push({ lease, day: d, cents: -amount * 100 }) }
      else if (k < 9 && live.length) {
        const [p] = live.splice(rnd(live.length), 1)
        const back = p.day + rnd(60 - p.day)
        expect((await giveBack(p.id, day(back))).status).toBe(201)
        want.rows.push({ lease: p.lease, day: back, cents: p.amount * 100 })
      } else if (k === 9) expect((await run(3)).status).toBeLessThan(300)
    }
    await run(3)
    const total = (lease: string | null, through: number) => want.rows.filter((r) => (!lease || r.lease === lease) && r.day <= through).reduce((a, r) => a + r.cents, 0)
    for (const n of [1, 2, 3]) {
      expect(Math.round((await owes(L(3, n))) * 100)).toBe(total(L(3, n), 99))
      expect((await statement(L(3, n), '2026-10-10', '2026-10-31')).closingCents).toBe(total(L(3, n), 30))
      expect((await statement(L(3, n), '2026-11-05', '2026-11-30')).closingCents).toBe(total(L(3, n), 99))
    }
    if (basis === 'accrual') expect([await bal(3, AR, '2026-10-31'), await bal(3, AR)]).toEqual([total(null, 30), total(null, 99)])
    for (const m of ['2026-10-31', '2026-11-30']) {
      expect(await sql(`SELECT ok FROM gl_close_check_tenant_balances('${E(3)}', '${m}')`)).toEqual([{ ok: true }])
      expect(await sql(`SELECT ok FROM close_check_deposits('${E(3)}', '${m}')`)).toEqual([{ ok: true }])
    }
  }, 60_000)
})
