/// <reference types="node" />
// Tenant activity when one tenant's deposit record stands in the way: that tenant waits, everyone else posts, and no
// order of voids leaves a tenant that can never post.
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
const ok = async (path: string, body?: unknown) => { const r = await call(path, body); expect({ path, ok: r.status < 300, error: r.error }).toEqual({ path, ok: true, error: undefined }); return r.data }
const sql = async <T>(q: string) => (await sb.pg.query<T>(q)).rows
const id = (k: string, n: number) => `6${k}000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const E = id('e', 1)
const A = (n: number) => id('a', n)
const L = (n: number) => id('1', n)
let today = ''

/** 1 checking, 2 receivables, 3 undeposited, 4 deposits held, 5 prepaid, 6 equity, 7 rent, 8 damages income. Two tenants. */
async function company(basis: 'accrual' | 'cash') {
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E}', 'Dunlin ${basis} LLC', '${basis}');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ${['asset', 'asset', 'asset', 'liability', 'liability', 'equity', 'income', 'income'].map((t, i) => `('${A(i + 1)}', '${E}', 'Account ${i + 1}', '${t}')`).join(',')};
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ${[['ar', 2], ['undeposited_funds', 3], ['security_deposit', 4], ['prepaid_rent', 5], ['rent', 7], ['other', 8]].map(([r, a]) => `('${E}', '${r}', '${A(a as number)}', 't')`).join(',')};
    INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES ('${E}', 'deposits_held', '${A(4)}', 't');
    INSERT INTO properties (id, name, address, city, state, gl_entity_id) VALUES ('${id('b', 1)}', 'Dunlin Park', '1 Sample Way', 'Sampleton', 'OH', '${E}');
    INSERT INTO units (id, property_id, suite, sf) SELECT ('6c000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, '${id('b', 1)}', g::text, 1000 FROM generate_series(1, 2) g;
    INSERT INTO tenants (id, name) VALUES ('${id('d', 1)}', 'Harbor Tile'), ('${id('d', 2)}', 'Acorn Cabinets');
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly)
      SELECT ('61000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, ('6c000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, ('6d000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'active', '2025-01-01', '2029-12-31', 1000 FROM generate_series(1, 2) g;
    SELECT gl_post_opening_balance('${E}', '2026-10-01', '[{"account_id":"${A(1)}","debit_cents":1000000},{"account_id":"${A(6)}","credit_cents":1000000}]', 't');
    SELECT gl_confirm_ar_tieout('${E}', 't');`)
  today = (await sql<{ d: string }>('SELECT gl_today()::text d'))[0].d
}
const charge = (n: number, lease: number, type: string, date: string, amount = 1000) => sb.pg.exec(`INSERT INTO charges (id, lease_id, amount, idempotency_key, charge_date, due_date, period_start, period_end, type, source, description) VALUES ('${id('9', n)}', '${L(lease)}', ${amount}, 'c${n}', '${date}', '${date}', '2026-11-01', '2026-11-30', '${type}', 'manual', 'x')`)
const pay = (n: number, lease: number, date: string, method = 'check', amount = 1000) => sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status, idempotency_key) VALUES ('${id('5', n)}', '${L(lease)}', '${date}', ${amount}, '${method}', ${method === 'ach_stripe' ? "'succeeded'" : 'NULL'}, 'p${n}')`)
const run = async (through = today) => { const p = await call(`/gl/entities/${E}/ar/run`, { through }); return p.status === 200 ? call(`/gl/entities/${E}/ar/run`, { through, apply: true, expected_plan_hash: p.data.plan_hash }) : p }
const deposit = (kind: string, n: number, date: string, extra = {}) => ok('/deposits/events', { kind, id: id('f', n), lease_id: L(1), event_date: date, amount: '1000.00', ...extra })
const voidIt = (n: number, date: string) => call(`/deposits/events/${id('f', n)}/void`, { void_date: date, reason: 'Entered by mistake' })

describe.each(['accrual', 'cash'] as const)('%s company', (basis) => {
  beforeEach(async () => { await sb.reset(); await company(basis) })

  it('an online payment returned after the damages record was already voided on a later day posts', async () => {
    await charge(1, 1, 'security_deposit', '2026-11-01'); await pay(1, 1, '2026-11-02', 'ach_stripe')
    expect((await run()).status).toBe(201)
    await deposit('applied_damages', 1, '2026-11-10', { account_id: A(8) })
    expect((await voidIt(1, today)).status).toBe(200)
    await sb.pg.exec(`UPDATE payments SET stripe_status = 'returned' WHERE id = '${id('5', 1)}'`)
    expect(await run()).toMatchObject({ status: 201, data: { posted: 1 } })
  })

  it.each([['applied_damages', { account_id: A(8) }], ['refunded', { account_id: A(1) }]] as const)('%s: a deposit bill voided first never leaves the tenant stuck', async (kind, extra) => {
    await charge(1, 1, 'security_deposit', '2026-11-01'); await pay(1, 1, '2026-11-02')
    expect((await run()).status).toBe(201)
    await deposit(kind, 1, '2026-11-10', extra)
    await sb.pg.exec(`UPDATE charges SET voided_at = '2026-11-12T18:00:00Z', void_reason = 'wrong tenant' WHERE id = '${id('9', 1)}'`)
    expect((await run()).status).toBe(422)
    const late = await voidIt(1, '2026-11-20')
    expect(late).toMatchObject({ status: 422, error: expect.stringContaining('2026-11-12') })
    expect((await voidIt(1, '2026-11-12')).status).toBe(200)
    expect(await run()).toMatchObject({ status: 201 })
  })

  it('one tenant whose activity cannot post does not hold up the others', async () => {
    await charge(1, 1, 'security_deposit', '2026-11-01'); await pay(1, 1, '2026-11-02')
    expect((await run()).status).toBe(201)
    await deposit('applied_damages', 1, '2026-11-10', { account_id: A(8) })
    await sb.pg.exec(`UPDATE charges SET voided_at = '2026-11-12T18:00:00Z', void_reason = 'wrong tenant' WHERE id = '${id('9', 1)}'`)
    await charge(2, 2, 'rent', '2026-11-01'); await pay(2, 2, '2026-11-03'); await charge(3, 1, 'rent', '2026-11-15', 700)
    const r = await run()
    expect(r).toMatchObject({ status: 201, data: { applied: true, posted: 2, waiting: [{ lease_id: L(1), items: 2, message: expect.stringContaining('Harbor Tile') }] } })
    // What waits is still planned, and the month cannot be signed without it.
    expect((await ok(`/gl/entities/${E}/ar/run`, { through: today })).items).toHaveLength(2)
    const check = async () => (await sql<{ ok: boolean }>(`SELECT ok FROM gl_close_check_tenant_activity('${E}', '2026-11-30')`))[0].ok
    expect(await check()).toBe(false)
    // With nobody else to post, it is refused as before.
    expect(await run()).toMatchObject({ status: 422, error: expect.stringContaining('Harbor Tile') })
    expect((await voidIt(1, '2026-11-12')).status).toBe(200)
    expect(await run()).toMatchObject({ status: 201, data: { posted: 2, waiting: [] } })
    expect(await check()).toBe(true)
    expect(await sql(`SELECT sum(debit_cents - credit_cents)::int n FROM gl_journal_lines WHERE entity_id = '${E}'`)).toEqual([{ n: 0 }])
  })
})

describe('cash company: the payment behind a deposit comes back, and what the deposit was used for was voided on a later day', () => {
  beforeEach(async () => { await sb.reset(); await company('cash') })
  const USES = [['refunded', { account_id: A(1) }], ['applied_rent', {}], ['applied_damages', { account_id: A(8) }]] as const
  const paid = async (kind: string, extra: object, method: string) => {
    await charge(1, 1, 'security_deposit', '2026-11-01'); await pay(1, 1, '2026-11-02', method)
    if (kind === 'applied_rent') await charge(2, 1, 'rent', '2026-11-05')
    expect((await run()).status).toBe(201)
    await deposit(kind, 1, '2026-11-10', extra)
  }

  it.each(USES)('%s, voided first: the return cannot be dated before that void', async (kind, extra) => {
    await paid(kind, extra, 'check')
    expect(await voidIt(1, '2026-11-20')).toMatchObject({ status: 200 })
    const back = (returned_on: string) => call(`/payments/${id('5', 1)}/return`, { returned_on, reason: 'Not enough funds' })
    expect(await back('2026-11-12')).toMatchObject({ status: 422, error: expect.stringContaining('2026-11-20') })
    expect((await back('2026-11-20')).status).toBe(201)
    expect(await run()).toMatchObject({ status: 201, data: { waiting: [] } })
  })

  it.each(USES)('%s, returned first and not posted: the void cannot be dated after the return', async (kind, extra) => {
    await paid(kind, extra, 'ach_stripe')
    await sb.pg.exec(`SET session_replication_role = replica; UPDATE payments SET stripe_status = 'returned', status_changed_at = '2026-11-12T18:00:00Z' WHERE id = '${id('5', 1)}'; SET session_replication_role = DEFAULT;`)
    expect(await voidIt(1, '2026-11-20')).toMatchObject({ status: 422, error: expect.stringContaining('2026-11-12') })
    expect((await voidIt(1, '2026-11-12')).status).toBe(200)
    expect(await run()).toMatchObject({ status: 201, data: { waiting: [] } })
  })

  it('a refund whose return was already decided can be voided on any day; what is owed back follows', async () => {
    await sb.pg.exec(`INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ('${A(9)}', '${E}', 'Due from tenants', 'asset')`)
    await paid('refunded', { account_id: A(1) }, 'check')
    expect((await call(`/payments/${id('5', 1)}/return`, { returned_on: '2026-11-12', reason: 'Not enough funds', owe_back_account_id: A(9) })).status).toBe(201)
    expect((await voidIt(1, '2026-11-20')).status).toBe(200)
    expect(await run()).toMatchObject({ status: 201 })
    expect((await sql<{ a: string; b: string }>(`SELECT gl_account_balance('${E}', '${A(9)}', '2026-11-15')::text a, gl_account_balance('${E}', '${A(9)}', '2026-11-30')::text b`))[0]).toEqual({ a: '100000', b: '0' })
  })
})
