/// <reference types="node" />
// Security deposits and owner funds through the real app on the real schema (every migration, PGlite).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { splitCents } from '../../server/lib/owner-funds'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); vi.spyOn(console, 'error').mockImplementation(() => {}) })

type J = { data: any; error?: any } // eslint-disable-line @typescript-eslint/no-explicit-any
const call = async (path: string, init?: Parameters<PgliteSupabase['request']>[1]) => {
  const res = await sb.request(path, init)
  return { status: res.status, ...((await res.json()) as J) }
}
const id = (k: string, n: number) => `4${k}000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const E = (n: number) => id('e', n)
const A = (e: number, n: number) => id('a', e * 100 + n)
const L = (n: number) => id('1', n)

/** Company n: accounts 1 bank, 2 AR, 3 undeposited, 4 deposits, 5 prepaid, 6 equity, 7 rent, 8 damages, 9 due from, 10 due to, 11 contributions, 12 distributions. */
async function company(n: number, basis: 'accrual' | 'cash', depositsOpening: number) {
  const types = ['asset', 'asset', 'asset', 'liability', 'liability', 'equity', 'income', 'income', 'asset', 'liability', 'equity', 'equity']
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E(n)}', 'Sample ${n} LLC', '${basis}');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ${types.map((t, i) => `('${A(n, i + 1)}', '${E(n)}', 'Account ${i + 1}', '${t}')`).join(',')};
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ${[['ar', 2], ['undeposited_funds', 3], ['security_deposit', 4], ['prepaid_rent', 5], ['rent', 7], ['other', 8]].map(([r, a]) => `('${E(n)}', '${r}', '${A(n, a as number)}', 't')`).join(',')};
    INSERT INTO properties (id, name, address, city, state, gl_entity_id) VALUES ('${id('b', n)}', 'Sample Park ${n}', '1 Sample Way', 'Sampleton', 'OH', '${E(n)}');
    INSERT INTO units (id, property_id, suite, sf) SELECT ('4c000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, '${id('b', n)}', g::text, 1000 FROM generate_series(1, 3) g;
    INSERT INTO tenants (id, name) SELECT ('4d000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, 'Sample Tenant ' || (${n * 10} + g) FROM generate_series(1, 3) g;
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly, security_deposit)
      SELECT ('41000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, ('4c000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, ('4d000000-0000-4000-8000-' || lpad((${n * 10} + g)::text, 12, '0'))::uuid, 'active', '2025-01-01', '2029-12-31', 1000, 1000 FROM generate_series(1, 3) g;
    SELECT gl_post_opening_balance('${E(n)}', '2026-10-01', '[{"account_id":"${A(n, 1)}","debit_cents":1000000},${depositsOpening ? `{"account_id":"${A(n, 4)}","credit_cents":${depositsOpening}},` : ''}{"account_id":"${A(n, 6)}","credit_cents":${1000000 - depositsOpening}}]', 't');`)
}
const event = (kind: string, n: number, over: Record<string, unknown>) => ({ body: { kind, id: id('f', n), lease_id: L(11), event_date: '2026-11-02', amount: '100.00', ...over } })

describe('security deposits', () => {
  it('opening list, preview then apply, then the whole life of a deposit ties to the ledger', async () => {
    await company(1, 'accrual', 150000)
    await sb.pg.exec(`SELECT gl_confirm_ar_tieout('${E(1)}', 't')`)
    const rows = [{ lease_id: L(11), amount: '1000.00' }, { lease_id: L(12), amount: '500.00' }]
    const short = await call('/api/deposits/opening', { body: { entity_id: E(1), rows: [{ lease_id: L(11), amount: '1000.00' }] } })
    expect(short.status).toBe(422)
    expect(short.data).toMatchObject({ difference_cents: 50000, errors: [expect.stringContaining('to the cent')] })
    const plan = await call('/api/deposits/opening', { body: { entity_id: E(1), rows } })
    expect(plan).toMatchObject({ status: 200, data: { total_cents: 150000, difference_cents: 0, applied: false } })
    expect((await call('/api/deposits/opening', { body: { entity_id: E(1), rows, apply: true, expected_plan_hash: '0'.repeat(64) } })).status).toBe(409)
    expect((await call('/api/deposits/opening', { body: { entity_id: E(1), rows, apply: true, expected_plan_hash: plan.data.plan_hash } })).status).toBe(201)

    const list = await call(`/api/deposits?entity_id=${E(1)}&as_of=2026-10-31`)
    expect(list.data).toMatchObject({ register_cents: 150000, ledger_cents: 150000, difference_cents: 0, opening: { ledger_cents: 150000, listed: true } })
    expect(list.data.rows.map((r: { status: string; difference_cents: number }) => [r.status, r.difference_cents])).toEqual([['match', 0], ['short', -50000], ['short', -100000]])

    expect(await call('/api/deposits/events', event('refunded', 1, { account_id: A(1, 1), amount: '1000.01' }))).toMatchObject({ status: 422, error: expect.stringContaining('cannot go below zero') })
    expect((await call('/api/deposits/events', event('applied_damages', 2, { account_id: A(1, 8), amount: '250.00' }))).status).toBe(201)
    expect((await call('/api/deposits/events', event('transferred_lease', 3, { to_lease_id: L(13), amount: '750.00' }))).status).toBe(201)
    // Applied to rent: the tenant's balance in the app drops with it.
    await sb.client.from('charges').insert({ lease_id: L(13), amount: 300, idempotency_key: 'r1', charge_date: '2026-11-01', due_date: '2026-11-01', period_start: '2026-11-01', period_end: '2026-11-30', type: 'rent', source: 'manual' })
    expect((await call('/api/deposits/events', event('applied_rent', 4, { lease_id: L(13), event_date: '2026-11-05', amount: '300.00' }))).status).toBe(201)
    const one = await call(`/api/deposits/leases/${L(13)}`)
    expect(one.data).toMatchObject({ tenant_owes_cents: 0, movements: [{ what: 'transferred_in', balance_cents: 75000 }, { what: 'applied_rent', balance_cents: 45000 }] })
    const pay = await sb.client.from('payments').select('amount, method, notes').eq('lease_id', L(13))
    expect(pay.data).toEqual([{ amount: 300, method: 'other', notes: 'Security deposit applied' }])
    // Once posted, receivables and the tenant's own balance agree at month end, and the close checks read clean.
    await sb.pg.exec('BEGIN')
    try {
      await sb.pg.exec(`SELECT gl_post_ar_batch('${E(1)}', '2026-11-30', (SELECT jsonb_agg(x.j ORDER BY x.n) FROM (
        SELECT 1 AS n, jsonb_build_object('kind', 'charge', 'source_id', id) AS j FROM charges UNION ALL SELECT 2, jsonb_build_object('kind', 'payment', 'source_id', id) FROM payments) x), 't')`)
      const ar = await sb.pg.query<{ gl: number; app: number }>(`SELECT gl_account_balance('${E(1)}', '${A(1, 2)}', '2026-11-30')::int AS gl, (SELECT sum(deposit_tenant_owes(id, '2026-11-30'))::int FROM leases) AS app`)
      expect(ar.rows[0]).toEqual({ gl: 0, app: 0 })
      expect((await sb.pg.query(`SELECT ok, difference_cents::int AS d FROM close_check_deposits('${E(1)}', '2026-11-30')`)).rows).toEqual([{ ok: true, d: 0 }])
    } finally { await sb.pg.exec('ROLLBACK') }
    expect((await sb.pg.query(`SELECT ok FROM close_check_deposits('${E(1)}', '2026-11-30')`)).rows).toEqual([{ ok: false }])
    // Voided: the payment goes, the balance returns.
    // Its payment is deleted, so a void in a later month would leave November short for good.
    expect(await call(`/api/deposits/events/${id('f', 4)}/void`, { body: { void_date: '2026-12-01', reason: 'wrong lease' } })).toMatchObject({ status: 422, error: expect.stringContaining('in the month of the application') })
    expect((await call(`/api/deposits/events/${id('f', 4)}/void`, { body: { void_date: '2026-11-06', reason: 'wrong lease' } })).status).toBe(200)
    expect((await call(`/api/deposits/leases/${L(13)}`)).data).toMatchObject({ tenant_owes_cents: 30000 })
    expect((await call(`/api/deposits/events/${id('f', 4)}/void`, { body: { void_date: '2026-11-06', reason: 'again' } })).status).toBe(409)
    expect((await call('/api/deposits/summary?as_of=2026-11-30')).data.companies).toEqual([expect.objectContaining({ register_cents: 125000, ledger_cents: 125000, difference_cents: 0 })])
  })

  it('a deposit billed in the app is counted once, and flagged when it was also recorded here', async () => {
    await company(2, 'cash', 0)
    expect((await call('/api/deposits/events', event('received', 5, { lease_id: L(21), account_id: A(2, 1), amount: '1000.00' }))).status).toBe(201)
    await sb.client.from('charges').insert({ lease_id: L(21), amount: 1000, idempotency_key: 'd1', charge_date: '2026-11-03', due_date: '2026-11-03', period_start: '2026-11-01', period_end: '2026-11-30', type: 'security_deposit', source: 'manual' })
    const list = await call(`/api/deposits?entity_id=${E(2)}&as_of=2026-11-30`)
    expect(list.data).toMatchObject({ register_cents: 100000, difference_cents: 0, possible_double_counts: [{ id: id('f', 5), cents: 100000 }] })
    // The other order is refused outright.
    expect(await call('/api/deposits/events', event('received', 6, { lease_id: L(21), account_id: A(2, 1), amount: '1000.00' }))).toMatchObject({ status: 422, error: expect.stringContaining('under Payments') })
    expect((await call(`/api/deposits/events/${id('f', 5)}/confirm-separate`, { body: { reason: 'second month' } })).status).toBe(200)
    expect((await call(`/api/deposits?entity_id=${E(2)}&as_of=2026-11-30`)).data.possible_double_counts).toEqual([])
  })

  it('refuses bad requests and unknown admins, and never leaks database text', async () => {
    await company(1, 'accrual', 0)
    expect((await call('/api/deposits/events', event('received', 7, { account_id: A(1, 1), amount: 100 }))).status).toBe(422)
    expect((await call('/api/deposits/events', event('received', 7, { account_id: A(1, 1), extra: 1 }))).status).toBe(422)
    const wrong = await call('/api/deposits/events', event('received', 7, { account_id: id('a', 999) }))
    expect(wrong.status).toBe(422)
    expect(JSON.stringify(wrong)).not.toMatch(/constraint|violates|deposit_events/)
    expect((await sb.request('/api/deposits/summary', { admin: null })).status).toBe(401)
    expect((await call(`/api/deposits?entity_id=nope`)).status).toBe(422)
  })
})

describe('owner funds', () => {
  const roles = (n: number) => ({ method: 'PUT', body: { entity_id: E(n), roles: { due_from_affiliates: A(n, 9), due_to_affiliates: A(n, 10), member_contributions: A(n, 11), member_distributions: A(n, 12) } } })
  const side = (n: number) => ({ entity_id: E(n), account_id: A(n, 1) })
  async function setup() {
    await company(1, 'accrual', 0); await company(2, 'cash', 0)
    for (const n of [1, 2]) expect((await call('/api/owner-funds/accounts', roles(n))).status).toBe(200)
    const members: string[] = []
    for (const name of ['Member One', 'Member Two', 'Member Three']) members.push((await call('/api/owner-funds/members', { body: { name } })).data.id)
    const shares = ['33.333333', '33.333333', '33.333334'].map((percent, i) => ({ member_id: members[i], percent }))
    for (const n of [1, 2]) expect((await call('/api/owner-funds/ownership', { body: { entity_id: E(n), effective_from: '2020-01-01', shares } })).status).toBe(201)
    return members
  }

  it('loans post in both companies or neither, and every pair nets to zero', async () => {
    await setup()
    const loan = (n: number, amount: string, treatment = 'loan', from = 1, to = 2) => ({ body: { kind: 'intercompany', treatment, id: id('7', n), from: side(from), to: side(to), transfer_date: '2026-11-02', amount } })
    expect((await call('/api/owner-funds/transfers', loan(1, '5000.00'))).status).toBe(201)
    // Resent after a lost answer: the same request is one transfer, a changed one is refused, never "recorded".
    expect((await call('/api/owner-funds/transfers', loan(1, '5000.00'))).status).toBe(201)
    expect((await call('/api/owner-funds/transfers', { body: { ...loan(1, '5000.00').body, from: { entity_id: E(1), account_id: A(1, 6) } } })).status).toBe(409)
    expect(await call('/api/owner-funds/transfers', loan(2, '5000.01', 'repayment', 2, 1))).toMatchObject({ status: 422, error: expect.stringContaining('$0.01 more') })
    expect((await call('/api/owner-funds/transfers', loan(3, '2000.00', 'repayment', 2, 1))).status).toBe(201)
    await sb.pg.exec(`SELECT gl_lock_period('${E(2)}', '2026-10-01', 't')`)
    const locked = await call('/api/owner-funds/transfers', { body: { ...loan(4, '10').body, transfer_date: '2026-10-15' } })
    expect(locked).toMatchObject({ status: 422, error: expect.stringContaining('locked') })
    const aff = await call('/api/owner-funds/affiliates?as_of=2026-11-30')
    expect(aff.data).toMatchObject({ all_net_to_zero: true, pairs: [{ a_says_cents: 300000, b_says_cents: -300000, difference_cents: 0 }] })
    expect((await call(`/api/owner-funds/transfers?entity_id=${E(2)}`)).data).toHaveLength(2)
  })

  it('splits by percentage in the database exactly as the library does, and reports by member and year', async () => {
    const members = await setup()
    const shares = members.map((member_id, i) => ({ member_id, share_units: i === 2 ? 33_333_334 : 33_333_333 }))
    let seed = 11
    let total = 0
    for (let n = 1; n <= 12; n++) {
      seed = (seed * 48271) % 2147483647
      const cents = 1 + (seed % 20000)
      total += cents
      const amount = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
      const preview = await call(`/api/owner-funds/split?entity_id=${E(1)}&date=2026-11-02&amount=${amount}`)
      const want = splitCents(cents, shares)
      expect(Object.fromEntries(preview.data.map((r: { member_id: string; cents: number }) => [r.member_id, r.cents]))).toEqual(Object.fromEntries(want.map((w) => [w.member_id, w.cents])))
      expect((await call('/api/owner-funds/transfers', { body: { kind: 'distribution', id: id('8', n), from: side(1), transfer_date: '2026-11-02', amount } })).status).toBe(201)
    }
    const over = { kind: 'distribution', id: id('8', 50), from: side(1), transfer_date: '2026-11-03', amount: '10.00', splits: [{ member_id: members[0], amount: '10.00' }] }
    expect((await call('/api/owner-funds/transfers', { body: over })).status).toBe(422)
    expect((await call('/api/owner-funds/transfers', { body: { ...over, split_reason: 'tax advance' } })).status).toBe(201)
    expect((await call('/api/owner-funds/transfers', { body: { kind: 'contribution', id: id('8', 51), to: side(2), transfer_date: '2026-11-03', amount: '99.99' } })).status).toBe(201)
    const cap = await call('/api/owner-funds/capital?from_year=2026&to_year=2026')
    expect(cap.data.ties).toBe(true)
    const sum = (k: string) => cap.data.rows.reduce((s: number, r: Record<string, number>) => s + r[k], 0)
    expect([sum('distributions_cents'), sum('contributions_cents')]).toEqual([total + 1000, 9999])
    // A hand-made entry in an equity account shows as a difference, not as a member's money.
    await sb.pg.exec(`SELECT gl_post_entry('${E(1)}', '2026-11-04', 'by hand', 'manual', 't', '[{"account_id":"${A(1, 12)}","debit_cents":5},{"account_id":"${A(1, 1)}","credit_cents":5}]')`)
    expect((await call('/api/owner-funds/capital?from_year=2026&to_year=2026')).data.ties).toBe(false)
  })

  it('keeps ownership honest', async () => {
    const members = await setup()
    const own = (effective_from: string, percent: string) => ({ body: { entity_id: E(1), effective_from, shares: [{ member_id: members[0], percent }] } })
    expect((await call('/api/owner-funds/ownership', own('2026-01-01', '99.999999'))).status).toBe(422)
    expect((await call('/api/owner-funds/ownership', own('2020-01-01', '100'))).status).toBe(409)
    const added = await call('/api/owner-funds/ownership', own('2026-12-01', '100'))
    expect(added.status).toBe(201)
    expect((await call(`/api/owner-funds/ownership?entity_id=${E(1)}`)).data).toHaveLength(2)
    expect((await call(`/api/owner-funds/ownership/${added.data.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await call('/api/owner-funds/members', { body: { name: 'member one' } })).status).toBe(409)
  })
})
