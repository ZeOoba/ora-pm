/// <reference types="node" />
// Review of the reviewers' own fixes, on the real schema: what each fix left open or refused that a bookkeeper needs.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())
beforeEach(() => sb.reset())

type J = { status: number; data: any; error?: any } // eslint-disable-line @typescript-eslint/no-explicit-any
const call = async (path: string, body?: unknown, method?: string): Promise<J> => {
  const res = await sb.request(`/api${path}`, { body, method })
  return { status: res.status, ...((await res.json()) as Omit<J, 'status'>) }
}
const ok = async (path: string, body?: unknown, method?: string) => { const r = await call(path, body, method); expect({ path, ok: r.status < 300, error: r.error }).toEqual({ path, ok: true, error: undefined }); return r.data }
const sql = async <T>(q: string) => (await sb.pg.query<T>(q)).rows
const id = (k: string, n: number) => `8${k}000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const E = id('e', 1)
const A = (n: number) => id('a', n)

/** 1 checking, 2 receivables, 3 undeposited, 4 deposits held, 5 prepaid, 6 equity, 7 rent. */
async function company(basis: 'accrual' | 'cash', tied = true) {
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E}', 'Plover ${basis} LLC', '${basis}');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ${['asset', 'asset', 'asset', 'liability', 'liability', 'equity', 'income'].map((t, i) => `('${A(i + 1)}', '${E}', 'Account ${i + 1}', '${t}')`).join(',')};`)
  if (!tied) return
  await sb.pg.exec(`
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ${[['ar', 2], ['undeposited_funds', 3], ['security_deposit', 4], ['prepaid_rent', 5], ['rent', 7]].map(([r, a]) => `('${E}', '${r}', '${A(a as number)}', 't')`).join(',')};
    INSERT INTO properties (id, name, address, city, state, gl_entity_id) VALUES ('${id('b', 1)}', 'Plover Park', '1 Sample Way', 'Sampleton', 'OH', '${E}');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('${id('c', 1)}', '${id('b', 1)}', '1', 1000);
    INSERT INTO tenants (id, name) VALUES ('${id('d', 1)}', 'Harbor Tile');
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly) VALUES ('${id('1', 1)}', '${id('c', 1)}', '${id('d', 1)}', 'active', '2025-01-01', '2029-12-31', 1000);
    SELECT gl_post_opening_balance('${E}', '2026-10-01', '[{"account_id":"${A(1)}","debit_cents":1000000},{"account_id":"${A(6)}","credit_cents":1000000}]', 't');
    SELECT gl_confirm_ar_tieout('${E}', 't');`)
}
const run = async (through: string) => { const p = await ok(`/gl/entities/${E}/ar/run`, { through }); return ok(`/gl/entities/${E}/ar/run`, { through, apply: true, expected_plan_hash: p.plan_hash }) }
const undeposited = async (end: string) => (await sql<{ ok: boolean; detail: string; items: unknown }>(`SELECT ok, detail, items FROM gl_close_check_undeposited_funds('${E}', '${end}')`))[0]

describe.each(['accrual', 'cash'] as const)('undeposited funds, %s company', (basis) => {
  it('an online payment that failed before any deposit is not a receipt waiting for deposit', async () => {
    await company(basis)
    await sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status, idempotency_key) VALUES ('${id('5', 1)}', '${id('1', 1)}', '2026-10-05', 1000, 'ach_stripe', 'succeeded', 'p1')`)
    await run('2026-10-31')
    expect((await undeposited('2026-10-31')).ok).toBe(false) // received and never at the bank: a person has to look
    await sb.pg.exec(`UPDATE payments SET stripe_status = 'returned' WHERE id = '${id('5', 1)}'`)
    await run((await sql<{ d: string }>(`SELECT gl_today()::text d`))[0].d)
    const day = (await sql<{ d: string }>(`SELECT (gl_today() + 40)::text d`))[0].d // both sides are old by then
    expect(await undeposited(day)).toMatchObject({ ok: true })
    expect((await undeposited('2026-10-31')).ok).toBe(false) // October did not know yet: its figure does not change
  })

  it('a returned check is two bank lines, and the close waits for both', async () => {
    await company(basis)
    await sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, idempotency_key) VALUES ('${id('5', 1)}', '${id('1', 1)}', '2026-10-05', 1000, 'check', 'p1')`)
    await run('2026-10-31')
    await ok(`/payments/${id('5', 1)}/return`, { returned_on: '2026-10-12', reason: 'Not enough funds' })
    await run((await sql<{ d: string }>(`SELECT gl_today()::text d`))[0].d)
    const r = await undeposited('2026-11-30')
    expect(r.ok).toBe(false)
    expect((r.items as { cents: number }[]).map((x) => x.cents).sort((x, y) => x - y)).toEqual([-100000, 100000])
  })
})

describe('account roles', () => {
  const roles = (ar: number, uf: number) => call(`/gl/entities/${E}/ar/accounts`, { roles: { ar: A(ar), undeposited_funds: A(uf) } }, 'PUT')
  it('two accounts chosen the wrong way round can be swapped in one save; one account still cannot have both roles', async () => {
    await company('accrual', false)
    expect((await roles(3, 2)).status).toBe(200)
    expect(await roles(2, 3)).toMatchObject({ status: 200 })
    expect((await sql(`SELECT role, account_id FROM gl_ar_accounts ORDER BY role`))).toEqual([{ role: 'ar', account_id: A(2) }, { role: 'undeposited_funds', account_id: A(3) }])
    expect(await roles(2, 2)).toMatchObject({ status: 422, error: expect.stringMatching(/needs one of its own/) })
  })

  it('a company whose two liability roles already shared an account before the rule can still save its other roles', async () => {
    await company('accrual', false)
    await sb.pg.exec(`SET session_replication_role = replica; INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ('${E}', 'prepaid_rent', '${A(5)}', 't'), ('${E}', 'security_deposit', '${A(5)}', 't'); SET session_replication_role = DEFAULT;`)
    expect(await call(`/gl/entities/${E}/ar/accounts`, { roles: { prepaid_rent: A(5), rent: A(7) } }, 'PUT')).toMatchObject({ status: 200 })
    expect((await call(`/gl/entities/${E}/ar/accounts`, { roles: { ar: A(2), undeposited_funds: A(2) } }, 'PUT')).status).toBe(422)
  })
})
