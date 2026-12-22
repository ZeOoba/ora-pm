/// <reference types="node" />
// Attacks on the month-end close with every module's REAL check in place (no stand-ins): checks that would
// pass while their subject is wrong, reasons that outlive the facts, the older lock route, and companies that
// use only part of the system. Books start 2026-09-01.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import type { CloseCheck, ClosePackage } from '../../server/lib/close'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())
beforeEach(() => sb.reset())

const call = async (path: string, body?: unknown, method?: string) => {
  const res = await sb.request(`/api${path}`, { body, method })
  return { status: res.status, ...((await res.json()) as { data: any; error?: string }) } // eslint-disable-line @typescript-eslint/no-explicit-any
}
const good = async (path: string, body?: unknown, method?: string) => {
  const r = await call(path, body, method)
  expect(r.status, `${path}: ${JSON.stringify(r.error)}`).toBeLessThan(300)
  return r.data
}
const E = 'e7000000-0000-4000-8000-000000000001'
const acct = (n: number) => `a7000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const [CHECKING, UF, AR, RENT, EQUITY, REPAIRS] = [1, 2, 3, 4, 5, 6].map(acct)
const lease = (n: number) => `47000000-0000-4000-8000-00000000000${n}`
/** A company with a chart and an opening balance; with `tenants`, a property and two leases, tied out. */
async function company({ tenants = false, bank = true } = {}) {
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E}', 'Heron Flex LLC', 'accrual');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type, qb_account_type) VALUES
      ${bank ? `('${CHECKING}', '${E}', 'Checking', 'asset', 'BANK')` : `('${CHECKING}', '${E}', 'Land', 'asset', 'FIXASSET')`}, ('${UF}', '${E}', 'Undeposited Funds', 'asset', 'OCASSET'), ('${AR}', '${E}', 'Receivables', 'asset', 'AR'),
      ('${RENT}', '${E}', 'Rent', 'income', 'INC'), ('${EQUITY}', '${E}', 'Equity', 'equity', 'EQUITY'), ('${REPAIRS}', '${E}', 'Repairs', 'expense', 'EXP');
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ('${E}', 'undeposited_funds', '${UF}', 't'), ('${E}', 'ar', '${AR}', 't'), ('${E}', 'rent', '${RENT}', 't');
    SELECT gl_post_opening_balance('${E}', '2026-09-01', '[{"account_id":"${CHECKING}","debit_cents":1000000},{"account_id":"${EQUITY}","credit_cents":1000000}]', 't');`)
  if (!tenants) return
  await sb.pg.exec(`
    INSERT INTO properties (id, name, address, city, state, gl_entity_id) VALUES ('17000000-0000-4000-8000-000000000001', 'Heron Court', '1 Main', 'Sampleton', 'OH', '${E}');
    INSERT INTO units (id, property_id, suite, sf) SELECT ('27000000-0000-4000-8000-00000000000' || n)::uuid, '17000000-0000-4000-8000-000000000001', n::text, 100 FROM generate_series(1, 2) n;
    INSERT INTO tenants (id, name) SELECT ('37000000-0000-4000-8000-00000000000' || n)::uuid, 'Tenant ' || n FROM generate_series(1, 2) n;
    INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly) SELECT ('47000000-0000-4000-8000-00000000000' || n)::uuid, ('37000000-0000-4000-8000-00000000000' || n)::uuid, ('27000000-0000-4000-8000-00000000000' || n)::uuid, '2026-01-01', '2030-12-31', 1000 FROM generate_series(1, 2) n;
    SELECT gl_confirm_ar_tieout('${E}', 't');`)
}
const pay = (n: number, date: string, amount: number) => good('/payments', { lease_id: lease(n), payment_date: date, amount, method: 'check', check_number: String(100 + n) })
async function run(through: string) {
  const { plan_hash } = await good(`/gl/entities/${E}/ar/run`, { through })
  await good(`/gl/entities/${E}/ar/run`, { through, apply: true, expected_plan_hash: plan_hash })
}
const pkg = (month: string): Promise<ClosePackage & { previous_reasons: Record<string, string> }> => good(`/close/${E}/${month}`)
const check = async (month: string, key: string): Promise<CloseCheck> => (await pkg(month)).checks.find((k) => k.key === key)!
const sign = async (month: string) => call(`/close/${E}/${month}/sign`, { state_hash: (await pkg(month)).state_hash })
/** Statement lines imported and each matched to the open item of the same amount and the given date. */
async function bankMonth(id: string, monthEnd: string, opening: number, lines: [string, string, number, string?][]) {
  if (lines.length) {
    const text = ['Date,Description,Amount', ...lines.map(([d, t, x]) => `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)},${t},${x.toFixed(2)}`)].join('\n')
    const { data: plan } = await call(`/banking/accounts/${id}/import`, { text, file_name: 'x.csv' })
    const body = { text, file_name: 'x.csv', mapping: plan.csv.mapping }
    const { plan_hash } = await good(`/banking/accounts/${id}/import`, body)
    await good(`/banking/accounts/${id}/import`, { ...body, apply: true, expected_plan_hash: plan_hash })
    const s = await good(`/banking/accounts/${id}/suggestions`)
    for (const [d, t, , itemDate] of lines) {
      const line = s.lines.find((l: { posted_date: string; description: string }) => l.posted_date === d && l.description === t)
      const item = s.open_items.find((i: { date: string; amount_cents: number }) => i.date === itemDate && i.amount_cents === line.amount_cents)
      await good(`/banking/accounts/${id}/matches`, { transaction_ids: [line.id], item_ids: [item.id] })
    }
  }
  const closing = opening + lines.reduce((x, l) => x + l[2] * 100, 0)
  const rec = await good(`/banking/accounts/${id}/reconciliation`, { statement_date: monthEnd, closing_balance: (closing / 100).toFixed(2) })
  await good(`/banking/reconciliations/${rec.id}/freeze`, { closing_balance_cents: closing })
}
const register = async () => (await good('/banking/accounts', { entity_id: E, account_id: CHECKING, name: 'Operating', last4: '4321', opening_date: '2026-08-31', opening_balance: '10000.00' })).id as string

describe('undeposited receipts', () => {
  it('an old check in the drawer is found even when a recent one of the same amount was deposited', async () => {
    await company({ tenants: true })
    const bank = await register()
    await pay(1, '2026-09-03', 1000) // sits in the drawer all month
    await pay(2, '2026-09-28', 1000)
    await run('2026-09-30')
    await bankMonth(bank, '2026-09-30', 1000000, [['2026-09-29', 'DEPOSIT', 1000, '2026-09-28']])
    const k = await check('2026-09', 'undeposited_funds')
    expect(k).toMatchObject({ status: 'needs_reason', difference_cents: 100000 })
    expect(k.items).toMatchObject([{ date: '2026-09-03', cents: 100000 }])
  })

  it('a reason given for one receipt does not cover another of the same amount', async () => {
    await company({ tenants: true })
    const bank = await register()
    await pay(1, '2026-09-03', 1000)
    await run('2026-09-30')
    const first = await check('2026-09', 'undeposited_funds')
    await good(`/close/${E}/2026-09/acknowledge`, { check: first.key, fingerprint: first.fingerprint, reason: 'Tenant 1 asked us to hold it' })
    expect((await check('2026-09', 'undeposited_funds')).status).toBe('acknowledged')
    // That check is deposited after all, and a different one turns up unbanked.
    await pay(2, '2026-09-04', 1000)
    await run('2026-09-30')
    await bankMonth(bank, '2026-09-30', 1000000, [['2026-09-29', 'DEPOSIT', 1000, '2026-09-03']])
    expect(await check('2026-09', 'undeposited_funds')).toMatchObject({ status: 'needs_reason', acknowledged: null, items: [{ date: '2026-09-04' }] })
  })

  it('a recent receipt, and a returned payment with its receipt, need no reason', async () => {
    await company({ tenants: true })
    await pay(2, '2026-09-28', 750)
    await sb.pg.exec(`INSERT INTO payments (lease_id, payment_date, amount, method, stripe_status, idempotency_key) VALUES ('${lease(1)}', '2026-09-02', 500, 'ach_stripe', 'succeeded', 'k')`)
    await run('2026-09-30')
    expect(await check('2026-09', 'undeposited_funds')).toMatchObject({ status: 'needs_reason', items: [{ date: '2026-09-02', cents: 50000 }] })
    await sb.pg.exec(`ALTER TABLE payments DISABLE TRIGGER payments_status_changed_at; UPDATE payments SET stripe_status = 'returned', status_changed_at = '2026-09-10 18:00Z' WHERE idempotency_key = 'k'; ALTER TABLE payments ENABLE TRIGGER payments_status_changed_at;`)
    await run('2026-09-30')
    expect(await check('2026-09', 'undeposited_funds')).toMatchObject({ status: 'passed', detail: '$750.00 received in the last 7 days is waiting for deposit.' })
  })
})

describe('the older lock route', () => {
  it('cannot lock around a failed check; months before the first required close can still be locked, oldest use only', async () => {
    await company() // Checking has money and no statement: the bank check fails
    const lock = (m: string) => call('/gl/periods/lock', { entity_id: E, period_start: `${m}-01` })
    expect((await check('2026-10', 'bank')).status).toBe('failed')
    expect(await lock('2026-10')).toMatchObject({ status: 422, error: expect.stringContaining('Month-end close') })
    expect((await sb.pg.query(`SELECT 1 FROM gl_periods WHERE status = 'locked'`)).rows).toEqual([])
    await good('/close/adopt', { entity_ids: [E], month: '2026-10' })
    for (const m of ['2026-08', '2026-09']) expect(await lock(m)).toMatchObject({ status: 200 })
    expect(await lock('2026-10')).toMatchObject({ status: 422, error: expect.stringContaining('signing its month-end close') })
    expect((await check('2026-10', 'previous_locked')).status).toBe('passed')
  })
})

describe('companies that use part of the system', () => {
  it('a quiet month: no tenants, bills, deposits, affiliates or QuickBooks, only a reconciled bank account', async () => {
    await company()
    const bank = await register()
    await bankMonth(bank, '2026-09-30', 1000000, [])
    const p = await pkg('2026-09')
    expect(Object.fromEntries(p.checks.map((k) => [k.key, k.status]))).toEqual({
      trial_balance: 'passed', previous_locked: 'not_applicable', tenant_activity: 'not_applicable', tenant_balances: 'not_applicable', bills: 'not_applicable', bank: 'passed', deposits: 'not_applicable',
      affiliates: 'not_applicable', quickbooks: 'not_applicable', recurring_entries: 'not_applicable', undeposited_funds: 'passed', usual_accounts: 'not_applicable', account_signs: 'passed', tenant_exceptions: 'needs_reason',
    })
    const k = p.checks.find((x) => x.key === 'tenant_exceptions')!
    await good(`/close/${E}/2026-09/acknowledge`, { check: k.key, fingerprint: k.fingerprint, reason: 'Holds no property' })
    // Out of order is refused; in order it closes.
    await bankMonth(bank, '2026-10-31', 1000000, [])
    expect(await sign('2026-10')).toMatchObject({ status: 422, error: expect.stringContaining('Earlier months locked') })
    expect((await sign('2026-09')).status).toBe(201)
    expect((await pkg('2026-10')).previous_reasons).toEqual({ tenant_exceptions: 'Holds no property' })
  })

  it('money in a bank account nobody registered blocks the close in words', async () => {
    await company()
    expect(await check('2026-09', 'bank')).toMatchObject({ status: 'failed', detail: expect.stringContaining('Checking has activity but no statements') })
    expect((await sign('2026-09')).status).toBe(422)
  })
})

describe('rent that belongs to no company', () => {
  it('is named on the board, because no company check can see it', async () => {
    await company()
    await sb.pg.exec(`
      INSERT INTO properties (id, name, address, city, state) VALUES ('17000000-0000-4000-8000-000000000009', 'Orphan Yard', '1 Main', 'Sampleton', 'OH'), ('17000000-0000-4000-8000-000000000008', 'Empty Yard', '1 Main', 'Sampleton', 'OH');
      INSERT INTO units (id, property_id, suite, sf) VALUES ('27000000-0000-4000-8000-000000000009', '17000000-0000-4000-8000-000000000009', '1', 100);
      INSERT INTO tenants (id, name) VALUES ('37000000-0000-4000-8000-000000000009', 'T');
      INSERT INTO leases (id, tenant_id, unit_id, start_date, end_date, base_rent_monthly) VALUES ('${lease(9)}', '37000000-0000-4000-8000-000000000009', '27000000-0000-4000-8000-000000000009', '2026-01-01', '2030-12-31', 1000);`)
    expect((await good('/close?month=2026-09')).unassigned).toEqual([])
    await pay(9, '2026-09-05', 1000)
    expect((await good('/close?month=2026-09')).unassigned).toEqual([{ id: '17000000-0000-4000-8000-000000000009', name: 'Orphan Yard' }])
    expect((await good('/close?month=2026-08')).unassigned).toEqual([])
  })
})
