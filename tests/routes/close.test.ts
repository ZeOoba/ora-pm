import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPgliteSupabase, TEST_ADMIN, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { monthsBack, previousMonth, type ClosePackage, type CloseRow } from '../../server/lib/close'

// Month-end close over the real schema: the unmodified routes against migration 0047 in PGlite. The
// attacks on the database rules are in supabase/tests/books_close.test.sql.
let sb: PgliteSupabase
const BOOKKEEPER = { id: 'b0000000-0000-4000-8000-000000000001', email: 'books@example.com' }
const KEYS = ['bills', 'bank', 'deposits', 'affiliates', 'quickbooks']

beforeAll(async () => {
  sb = await startPgliteSupabase({ ADMIN_EMAILS: `${TEST_ADMIN.email},${BOOKKEEPER.email}`, GL_PERIOD_LOCK_EMAILS: TEST_ADMIN.email })
  // Stand-ins for the other modules' checks (built in parallel).
  await sb.pg.exec(`CREATE TABLE close_stub (key text PRIMARY KEY, ok boolean, detail text); ` + KEYS.map((k) => `
    INSERT INTO close_stub VALUES ('${k}', true, 'Fine.');
    DROP FUNCTION IF EXISTS public.close_check_${k}(uuid, date);
    CREATE FUNCTION public.close_check_${k}(p_entity_id uuid, p_month_end date) RETURNS TABLE (ok boolean, difference_cents bigint, detail text) LANGUAGE sql STABLE
      AS $$ SELECT s.ok, 0::bigint, s.detail FROM close_stub s WHERE s.key = '${k}' $$;`).join('\n'))
  await sb.local.adapter.reloadSchema()
}, 120_000)
afterAll(() => sb.stop())

async function ok<T>(path: string, init?: Parameters<PgliteSupabase['request']>[1]): Promise<T> {
  const res = await sb.request(path, init)
  const json = (await res.json()) as { data: T }
  expect(res.status, JSON.stringify(json)).toBeLessThan(300)
  return json.data
}
async function refused(status: number, path: string, init?: Parameters<PgliteSupabase['request']>[1]): Promise<string> {
  const res = await sb.request(path, init)
  const json = (await res.json()) as { error: string }
  expect(res.status, JSON.stringify(json)).toBe(status)
  return json.error
}

let seq = 0
/** A company with books from 2026-05-01, a property, `leases` leases and a chart; returns ids. */
async function company(basis: 'accrual' | 'cash', leases: number) {
  const n = ++seq
  const { id } = await ok<{ id: string }>('/api/gl/entities', { body: { name: `Test Holding ${n} LLC`, accounting_basis: basis } })
  const chart = [['1000', 'Checking', 'asset'], ['1200', 'Receivables', 'asset'], ['1499', 'Undeposited', 'asset'], ['2300', 'Prepaid Rent', 'liability'], ['2200', 'Deposits', 'liability'],
    ['3000', 'Equity', 'equity'], ['4000', 'Rent', 'income'], ['4100', 'Late Fees', 'income'], ['1300', 'Prepaid Insurance', 'asset'], ['6100', 'Insurance', 'expense']]
  const accounts = await ok<{ id: string; number: string }[]>(`/api/gl/entities/${id}/accounts`, { body: { accounts: chart.map(([number, qb_name, account_type]) => ({ number, qb_name, account_type })) } })
  const acct = Object.fromEntries(accounts.map((a) => [a.number, a.id]))
  await ok(`/api/gl/entities/${id}/ar/accounts`, { method: 'PUT', body: { roles: { ar: acct['1200'], undeposited_funds: acct['1499'], prepaid_rent: acct['2300'], security_deposit: acct['2200'], rent: acct['4000'], late_fee: acct['4100'] } } })
  const { rows } = await sb.pg.query<{ id: string }>(`
    WITH p AS (INSERT INTO properties (name, address, city, state, zip, gl_entity_id) VALUES ('Flex ${n}', '1 Test Way', 'Testville', 'OH', '00000', '${id}') RETURNING id),
         u AS (INSERT INTO units (property_id, suite, sf) SELECT p.id, 'S' || g, 1000 FROM p, generate_series(1, ${leases}) g RETURNING id),
         t AS (INSERT INTO tenants (name) VALUES ('Tenant ${n}') RETURNING id)
    INSERT INTO leases (tenant_id, unit_id, start_date, end_date, base_rent_monthly) SELECT t.id, u.id, '2026-01-01', '2030-12-31', 1000 FROM t, u RETURNING id`)
  return { id, acct, leases: rows.map((r) => r.id).sort() }
}
async function openBooks(co: Awaited<ReturnType<typeof company>>, basis: 'accrual' | 'cash') {
  // The opening control balance is what the app shows the day before the books start.
  const { rows } = await sb.pg.query<{ ar: number; credit: number }>(`
    SELECT coalesce(sum(x.net), 0)::int AS ar, coalesce(sum(greatest(0, -x.net)), 0)::int AS credit
      FROM (SELECT sum(CASE WHEN kind = 'payment' THEN -cents ELSE cents END) AS net FROM gl_ar_tieout_source('${co.id}', '2026-04-30') WHERE counted GROUP BY lease_id) x`)
  const control = basis === 'accrual' ? rows[0].ar : -rows[0].credit
  const side = (account_id: string, net: number) => ({ account_id, debit_cents: Math.max(net, 0), credit_cents: Math.max(-net, 0) })
  const lines = [side(co.acct['1000'], 1_000_000), side(co.acct['1300'], 100_000), side(co.acct[basis === 'accrual' ? '1200' : '2300'], control), side(co.acct['3000'], -1_100_000 - control)].filter((l) => l.debit_cents || l.credit_cents)
  const { error } = await sb.client.rpc('gl_post_opening_balance', { p_entity_id: co.id, p_start_date: '2026-05-01', p_lines: lines, p_posted_by: 't' })
  expect(error).toBeNull()
  await ok(`/api/gl/entities/${co.id}/ar/tieout`, { body: {} })
}
type ArRun = { items: { kind: string; source_id: string; date: string; cents: number }[]; plan_hash: string }
const preview = (id: string, through: string) => ok<ArRun>(`/api/gl/entities/${id}/ar/run`, { body: { through } })
async function postAr(id: string, through: string) {
  const plan = await preview(id, through)
  await ok(`/api/gl/entities/${id}/ar/run`, { body: { through, apply: true, expected_plan_hash: plan.plan_hash } })
}

describe('months', () => {
  it('steps across years', () => {
    expect(previousMonth('2027-01-02')).toBe('2026-12')
    expect(previousMonth('2026-11-30')).toBe('2026-10')
    expect(monthsBack('2026-11-01', 12)).toBe('2025-12-01')
    expect(monthsBack('2026-01-01', 2)).toBe('2025-12-01')
    expect(monthsBack('2026-12-01', 1)).toBe('2026-12-01')
  })
})

describe('closing a month from start to finish', () => {
  it('shows what blocks, takes a reason, signs and locks, and the old lock route no longer gets around it', async () => {
    const co = await company('accrual', 1)
    await openBooks(co, 'accrual')
    const row = async () => (await ok<{ companies: CloseRow[] }>('/api/close?month=2026-05')).companies.find((x) => x.entity.id === co.id)!
    await sb.pg.exec(`INSERT INTO charges (lease_id, charge_date, due_date, period_start, period_end, idempotency_key, type, amount) VALUES ('${co.leases[0]}', '2026-05-01', '2026-05-01', '2026-05-01', '2026-05-31', gen_random_uuid()::text, 'rent', 1000)`)
    await sb.pg.exec(`UPDATE close_stub SET ok = false, detail = 'Checking is not reconciled.' WHERE key = 'bank'`)
    let r = await row()
    expect(r.status).toBe('blocked')
    expect(r.checks.filter((k) => k.status === 'failed').map((k) => k.key)).toEqual(['tenant_activity', 'tenant_balances', 'bank'])
    expect(r).not.toHaveProperty('trial_balance')
    await postAr(co.id, '2026-05-31')
    const sign = (admin?: { id: string; email: string }, hash = r.state_hash) => ({ body: { state_hash: hash }, ...(admin ? { admin } : {}) })
    r = await row()
    expect(await refused(422, `/api/close/${co.id}/2026-05/sign`, sign())).toBe('this month cannot be closed yet. Fix: Bank reconciled')
    await sb.pg.exec(`UPDATE close_stub SET ok = true, detail = 'Fine.' WHERE key = 'bank'`)

    // A recurring entry due this month: preview, post, and nothing left.
    await ok('/api/close/recurring', { body: { entity_id: co.id, name: 'Insurance', debit_account_id: co.acct['6100'], credit_account_id: co.acct['1300'], monthly: '333.33', total_cap: '1000.00', start_month: '2026-05', end_month: '2026-07' } })
    expect((await row()).checks.find((k) => k.key === 'recurring_entries')?.status).toBe('failed')
    const plan = await ok<{ plan_hash: string; total_cents: number }>('/api/close/recurring/run', { body: { month: '2026-05', entity_ids: [co.id] } })
    expect(plan.total_cents).toBe(33333)
    expect(await refused(409, '/api/close/recurring/run', { body: { month: '2026-05', entity_ids: [co.id], apply: true, expected_plan_hash: '0'.repeat(64) } })).toMatch(/preview again/)
    expect((await ok<{ posted: number }>('/api/close/recurring/run', { body: { month: '2026-05', entity_ids: [co.id], apply: true, expected_plan_hash: plan.plan_hash } })).posted).toBe(1)

    // A refund larger than the expense: a warning that needs a reason.
    await ok('/api/gl/journal', { body: { entity_id: co.id, entry_date: '2026-05-10', memo: 'refund', lines: [{ account_id: co.acct['1000'], debit: '500.00' }, { account_id: co.acct['6100'], credit: '500.00' }] } })
    r = await row()
    const warn = r.checks.find((k) => k.key === 'account_signs')!
    expect(warn.status).toBe('needs_reason')
    expect(await refused(422, `/api/close/${co.id}/2026-05/sign`, sign())).toMatch(/give a reason first for: Unusual balances/)
    await ok(`/api/close/${co.id}/2026-05/acknowledge`, { body: { check: warn.key, fingerprint: warn.fingerprint, reason: 'Policy refund' }, admin: BOOKKEEPER })
    await ok(`/api/close/${co.id}/2026-05/notes`, { body: { note: 'Refund letter on file.' }, admin: BOOKKEEPER })

    const seen = await ok<ClosePackage>(`/api/close/${co.id}/2026-05`)
    expect(seen.status).toBe('ready')
    expect(seen.trial_balance!.debit_cents).toBe(seen.trial_balance!.credit_cents)
    expect(await refused(403, `/api/close/${co.id}/2026-05/sign`, sign(BOOKKEEPER, seen.state_hash))).toMatch(/designated approver/)
    expect(await refused(409, `/api/close/${co.id}/2026-05/sign`, sign())).toMatch(/something changed since you looked/)
    await ok(`/api/close/${co.id}/2026-05/sign`, sign(undefined, seen.state_hash))

    const closed = await ok<ClosePackage & { previous_reasons: Record<string, string> }>(`/api/close/${co.id}/2026-05`)
    expect(closed).toMatchObject({ status: 'closed', signed_by: TEST_ADMIN.email, state_hash: seen.state_hash, checks: seen.checks, trial_balance: seen.trial_balance, notes: seen.notes })
    expect(closed.days_to_close).toBeGreaterThan(0)
    expect((await ok<{ previous_reasons: Record<string, string> }>(`/api/close/${co.id}/2026-06`)).previous_reasons).toEqual({ account_signs: 'Policy refund' })
    const hist = await ok<{ items: { entity_id: string; month: string; how: string }[] }>('/api/close/history?through=2026-06&months=2')
    expect(hist.items.filter((i) => i.entity_id === co.id)).toMatchObject([{ month: '2026-05-01', how: 'closed' }])

    // The older route is now refused for this company, in words, by the database.
    expect(await refused(422, '/api/gl/periods/lock', { body: { entity_id: co.id, period_start: '2026-06-01' } })).toMatch(/signing its month-end close/)
    // Undoing a recurring entry of a closed month lands in the open one.
    const rec = await ok<{ entries: { id: string; entity_id: string }[] }>('/api/close/recurring?month=2026-05')
    expect((await ok<{ void_date: string }>(`/api/close/recurring/entries/${rec.entries[0].id}/void`, { body: { reason: 'wrong policy' } })).void_date).toBe('2026-06-01')
  })

  it('adoption, settings and input checks', async () => {
    const co = await company('accrual', 1)
    await openBooks(co, 'accrual')
    expect(await refused(422, '/api/gl/periods/lock', { body: { entity_id: co.id, period_start: '2026-05-01' } })).toMatch(/Month-end close/)
    expect(await refused(403, '/api/close/adopt', { body: { entity_ids: [co.id], month: '2026-06' }, admin: BOOKKEEPER })).toMatch(/approver/)
    expect(await ok('/api/close/adopt', { body: { entity_ids: [co.id], month: '2026-06' } })).toEqual({ changed: 1 })
    expect(await ok('/api/close/adopt', { body: { entity_ids: [co.id], month: '2026-07' } })).toEqual({ changed: 0 })
    await ok('/api/gl/periods/lock', { body: { entity_id: co.id, period_start: '2026-05-01' } }) // before its close starts
    await refused(422, '/api/gl/periods/lock', { body: { entity_id: co.id, period_start: '2026-06-01' } })
    await ok(`/api/close/${co.id}/settings`, { method: 'PUT', body: { undeposited_days: 3 } })
    expect(await ok<ClosePackage>(`/api/close/${co.id}/2026-06`)).toMatchObject({ adopted_from: '2026-06-01', undeposited_days: 3 })
    await ok(`/api/close/${co.id}/contra-accounts`, { body: { account_id: co.acct['1300'], reason: 'contra account' } })
    expect((await ok<ClosePackage>(`/api/close/${co.id}/2026-06`)).checks.find((k) => k.key === 'account_signs')?.status).toBe('needs_reason') // it holds a debit, now the unusual side
    await ok(`/api/close/${co.id}/contra-accounts/${co.acct['1300']}`, { method: 'DELETE' })
    await refused(422, '/api/close?month=2026-13')
    await refused(422, `/api/close/nope/2026-05`)
    await refused(422, `/api/close/${co.id}/2026-05/sign`, { body: { state_hash: 'x', signed_by: 'someone' } })
    await refused(404, `/api/close/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}/2026-05`)
    await refused(422, '/api/close/recurring', { body: { entity_id: co.id, name: 'x', debit_account_id: co.acct['6100'], credit_account_id: co.acct['1300'], monthly: '1.005', total_cap: '5', start_month: '2026-06', end_month: '2026-07' } })
    await refused(422, '/api/close/recurring/run', { body: { month: '2026-05', apply: true } })
  })
})

// The SQL "nothing left to post" and "tenant balances tie" against the posting planners (gl-ar-posting.ts,
// gl-ar-cash-posting.ts), which were written and reviewed separately, over random tenant histories.
describe('tenant checks agree with the posting planners on random histories', () => {
  function rng(seed: number) {
    let s = seed
    return (n: number) => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return Math.floor((s / 0x80000000) * n) }
  }
  const MONTH_ENDS = ['2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31']
  it.each([['accrual', 1], ['accrual', 2], ['accrual', 3], ['cash', 4], ['cash', 5], ['cash', 6]] as const)('%s, seed %i', async (basis, seed) => {
    const r = rng(seed * 7919)
    const co = await company(basis, 3)
    const day = (from: number, span: number) => new Date(Date.UTC(2026, from, 1 + r(span))).toISOString().slice(0, 10)
    const cents = () => ((50 + r(200000)) / 100).toFixed(2)
    const charge = (d: string) => `INSERT INTO charges (lease_id, charge_date, due_date, period_start, period_end, idempotency_key, type, amount) VALUES ('${co.leases[r(3)]}', '${d}', '${d}', '${d}', '${d}', gen_random_uuid()::text, '${['rent', 'rent', 'late_fee'][r(3)]}', ${cents()});`
    const payment = (d: string) => {
      const ach = r(2) === 0
      const status = ['succeeded', 'succeeded', 'processing', 'failed'][r(4)]
      return `INSERT INTO payments (lease_id, payment_date, amount, method, stripe_status, status_changed_at, idempotency_key) VALUES ('${co.leases[r(3)]}', '${d}', ${cents()}, ${ach ? `'ach_stripe', '${status}', '${d} 18:00Z'` : `'check', NULL, NULL`}, gen_random_uuid()::text);`
    }
    // Statuses are stamped by a trigger; it is off here so history can be dated.
    const run = (sql: string) => sb.pg.exec(`ALTER TABLE payments DISABLE TRIGGER payments_status_changed_at; ${sql} ALTER TABLE payments ENABLE TRIGGER payments_status_changed_at;`)
    await run([...Array(4)].map(() => charge(day(3, 28)) + payment(day(3, 28))).join(''))
    await openBooks(co, basis)

    const mine = `lease_id = ANY ('{${co.leases.join(',')}}')`
    let locked = ''
    let compared = 0
    for (let round = 0; round < 6; round++) {
      await run([...Array(5)].map(() => (r(2) ? charge : payment)(day(4, 115))).join(''))
      // Void some charges and settle or fail some payments, on dates after the fact.
      await run(`
        UPDATE charges SET voided_at = (greatest(charge_date, '2026-05-01') + ${r(40)})::timestamp AT TIME ZONE 'America/Chicago' + interval '9 hours', void_reason = 'test'
         WHERE id = (SELECT id FROM charges WHERE ${mine} AND voided_at IS NULL ORDER BY md5(id::text || '${round}') LIMIT 1);
        UPDATE payments SET stripe_status = CASE stripe_status WHEN 'processing' THEN 'succeeded' ELSE 'returned' END, status_changed_at = (greatest(payment_date, '2026-05-01') + ${r(40)})::timestamp AT TIME ZONE 'America/Chicago' + interval '9 hours'
         WHERE id = (SELECT id FROM payments WHERE ${mine} AND stripe_status IN ('processing', 'succeeded') ORDER BY md5(id::text || '${round}') LIMIT 1);`)
      if (round === 3) {
        await postAr(co.id, '2026-05-31')
        await ok('/api/close/adopt', { body: { entity_ids: [co.id], month: '2026-06' } })
        await ok('/api/gl/periods/lock', { body: { entity_id: co.id, period_start: '2026-05-01' } })
        locked = '2026-05-31'
      } else if (r(3)) await postAr(co.id, [...MONTH_ENDS, '2026-10-31'][r(5)])

      const all = basis === 'cash' ? await preview(co.id, '2026-12-01') : null
      for (const end of MONTH_ENDS) {
        const planned = (all ?? (await preview(co.id, end))).items.filter((i) => i.date <= end)
        const { rows: got } = await sb.pg.query<{ kind: string; source_id: string; d: string; cents: number }>(`SELECT kind, source_id, item_date::text AS d, cents::int FROM gl_close_ar_pending('${co.id}', '${end}')`)
        // A void of a charge that is itself unposted is implied by the charge.
        const unposted = new Set(planned.filter((i) => i.kind === 'charge').map((i) => i.source_id))
        const want = planned.filter((i) => !(i.kind === 'charge_void' && unposted.has(i.source_id))).map((i) => `${i.kind}:${i.source_id}:${i.date}:${i.cents}`).sort()
        expect(got.map((g) => `${g.kind}:${g.source_id}:${g.d}:${g.cents}`).sort(), `${basis} seed ${seed} round ${round} ${end}`).toEqual(want)
        compared += want.length
      }
      // Fully posted: tenant balances equal the control account at every open month end, to the cent.
      if (round === 5) {
        for (const end of MONTH_ENDS) await postAr(co.id, end)
        await postAr(co.id, '2026-12-01')
        for (const end of MONTH_ENDS.filter((e) => e > locked)) {
          const { rows } = await sb.pg.query<{ ok: boolean; detail: string }>(`SELECT ok, detail FROM gl_close_check_tenant_balances('${co.id}', '${end}')`)
          expect(rows[0].ok, `${basis} seed ${seed} ${end}: ${rows[0].detail}`).toBe(true)
        }
      }
    }
    expect(compared).toBeGreaterThan(10)
  }, 60_000)
})
