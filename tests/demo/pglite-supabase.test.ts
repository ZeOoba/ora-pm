/// <reference types="node" />
// The PostgREST stand-in, exercised through supabase-js against every real migration. Route tests and the trial
// build both rest on it, so each behaviour the routes depend on is pinned here.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(() => sb.stop())

let seq = 0
async function lease(status = 'active') {
  const n = ++seq
  const p = await sb.client.from('properties').insert({ name: `Property ${n}`, address: '1 Sample Way', city: 'Sampleton', state: 'OH' }).select().single()
  const u = await sb.client.from('units').insert({ property_id: p.data!.id, suite: `${n}00`, sf: 5000 }).select().single()
  const t = await sb.client.from('tenants').insert({ name: `Tenant ${n}` }).select().single()
  const l = await sb.client.from('leases').insert({ unit_id: u.data!.id, tenant_id: t.data!.id, status, start_date: '2025-01-01', end_date: '2027-12-31', base_rent_monthly: 1000.5 }).select().single()
  expect(l.error).toBeNull()
  return { property: p.data!, unit: u.data!, tenant: t.data!, lease: l.data! }
}
const charge = (lease_id: string, amount: number, key: string, extra: Record<string, unknown> = {}) => ({
  lease_id, amount, idempotency_key: key, charge_date: '2026-01-01', due_date: '2026-01-05', period_start: '2026-01-01', period_end: '2026-01-31', type: 'rent', source: 'manual', ...extra,
})

beforeEach(async () => { await sb.reset() })

describe('reads', () => {
  it('embeds many-to-one and one-to-many, nested, with * and column lists', async () => {
    const a = await lease()
    await sb.client.from('charges').insert([charge(a.lease.id, 10, 'k1'), charge(a.lease.id, 20.25, 'k2')])
    const { data, error } = await sb.client.from('leases')
      .select('*, tenants(name), units(suite, sf, properties(name)), charges(amount), lease_amendments(*)').eq('id', a.lease.id).single()
    expect(error).toBeNull()
    expect(data).toMatchObject({ base_rent_monthly: 1000.5, tenants: { name: a.tenant.name }, units: { suite: a.unit.suite, sf: 5000, properties: { name: a.property.name } }, lease_amendments: [] })
    expect((data!.charges as { amount: number }[]).map((c) => c.amount).sort()).toEqual([10, 20.25])
  })

  it('filters on an !inner embed, and only trims rows of a plain embed', async () => {
    const a = await lease(); const b = await lease()
    const inner = await sb.client.from('leases').select('id, tenants!inner(name)').eq('tenants.name', b.tenant.name)
    expect(inner.data).toEqual([{ id: b.lease.id, tenants: { name: b.tenant.name } }])
    const left = await sb.client.from('leases').select('id, tenants(name)').eq('tenants.name', b.tenant.name).in('id', [a.lease.id])
    expect(left.data).toEqual([{ id: a.lease.id, tenants: null }])
    const viaNull = await sb.client.from('leases').select('id, charges(id)').is('charges', null).order('id')
    expect(viaNull.data).toHaveLength(2)
  })

  it('counts exactly, pages, and answers 416 PGRST103 past the end', async () => {
    for (let i = 0; i < 5; i++) await sb.client.from('tenants').insert({ name: `N${i}` })
    const page = await sb.client.from('tenants').select('name', { count: 'exact' }).order('name', { ascending: false }).range(1, 2)
    expect(page).toMatchObject({ count: 5, status: 206, data: [{ name: 'N3' }, { name: 'N2' }] })
    const head = await sb.client.from('tenants').select('id', { count: 'exact', head: true }).gt('name', 'N2')
    expect(head).toMatchObject({ count: 2, data: null, error: null })
    const past = await sb.client.from('tenants').select('name', { count: 'exact' }).range(50, 60)
    expect(past.error).toMatchObject({ code: 'PGRST103' }); expect(past.status).toBe(416)
    const uncounted = await sb.client.from('tenants').select('name').range(50, 60)
    expect(uncounted.data).toEqual([])
  })

  it('caps every read at 1,000 rows without saying so', async () => {
    await sb.pg.exec(`INSERT INTO tenants (name) SELECT 'T' || g FROM generate_series(1, 1200) g`)
    expect((await sb.client.from('tenants').select('id')).data).toHaveLength(1000)
    expect((await sb.client.from('tenants').select('id').limit(1100)).data).toHaveLength(1000)
  })

  it('quotes hostile values, in filters, in lists and in or()', async () => {
    const names = [`O'Neil, "Q" (x)`, 'back\\slash', '100%_done', `'; DROP TABLE tenants; --`, 'plain']
    await sb.client.from('tenants').insert(names.map((name) => ({ name })))
    for (const n of names) expect((await sb.client.from('tenants').select('name').eq('name', n)).data).toEqual([{ name: n }])
    // supabase-js quotes a value holding , ( or ) but does not escape a " inside it, so leave that one out, as on Supabase.
    expect((await sb.client.from('tenants').select('name').in('name', names.slice(1))).data).toHaveLength(4)
    expect((await sb.client.from('tenants').select('name').in('name', [])).data).toEqual([])
    const like = await sb.client.from('tenants').select('name').or('name.ilike."%\\\\%\\\\_%",name.eq.plain').order('name')
    expect(like.data).toEqual([{ name: '100%_done' }, { name: 'plain' }])
  })

  it('evaluates and/or/not trees like the Stripe filter in cron.ts', async () => {
    const a = await lease()
    const pay = (method: string, stripe_status: string | null, k: string) => ({ lease_id: a.lease.id, payment_date: '2026-01-02', amount: 1, method, stripe_status, idempotency_key: k })
    const ins = await sb.client.from('payments').insert([pay('check', null, 'a'), pay('ach_stripe', 'succeeded', 'b'), pay('ach_stripe', 'failed', 'c')])
    expect(ins.error).toBeNull()
    const { data } = await sb.client.from('payments').select('idempotency_key').or('method.in.(check,wire,other),and(method.eq.ach_stripe,stripe_status.eq.succeeded)').order('idempotency_key')
    expect(data).toEqual([{ idempotency_key: 'a' }, { idempotency_key: 'b' }])
    const not = await sb.client.from('payments').select('idempotency_key').not('stripe_status', 'is', null).neq('stripe_status', 'failed')
    expect(not.data).toEqual([{ idempotency_key: 'b' }])
  })

  it('single() is 406 PGRST116 on none or many; maybeSingle() is null on none', async () => {
    expect((await sb.client.from('tenants').select('*').single()).error).toMatchObject({ code: 'PGRST116', details: 'The result contains 0 rows' })
    expect(await sb.client.from('tenants').select('*').maybeSingle()).toMatchObject({ data: null, error: null })
    await sb.client.from('tenants').insert([{ name: 'a' }, { name: 'b' }])
    expect((await sb.client.from('tenants').select('*').single()).error?.code).toBe('PGRST116')
    expect((await sb.client.from('tenants').select('*').maybeSingle()).error?.code).toBe('PGRST116')
  })

  it('reports unknown names the way PostgREST does', async () => {
    expect((await sb.client.from('nope').select('*'))).toMatchObject({ status: 404, error: { code: 'PGRST205' } })
    expect((await sb.client.from('tenants').select('nope'))).toMatchObject({ status: 400, error: { code: '42703', message: 'column tenants.nope does not exist' } })
    expect((await sb.client.from('tenants').select('id, gl_periods(*)')).error).toMatchObject({ code: 'PGRST200' })
    expect((await sb.client.from('tenants').insert({ nope: 1 }))).toMatchObject({ status: 400, error: { code: 'PGRST204' } })
    expect((await sb.client.from('tenants').select('id').eq('id', 'not-a-uuid'))).toMatchObject({ status: 400, error: { code: '22P02' } })
    expect((await sb.client.rpc('nope', { a: 1 }))).toMatchObject({ status: 404, error: { code: 'PGRST202' } })
  })
})

describe('writes', () => {
  it('bulk insert is one transaction and returns no body unless asked', async () => {
    const a = await lease()
    const bad = await sb.client.from('charges').insert([charge(a.lease.id, 5, 'dup'), charge(a.lease.id, 6, 'dup')])
    expect(bad).toMatchObject({ status: 409, error: { code: '23505' } })
    expect(bad.error!.message).toContain('charges_idempotency_key')
    expect((await sb.client.from('charges').select('id')).data).toEqual([])
    expect(await sb.client.from('charges').insert(charge(a.lease.id, 5, 'one'))).toMatchObject({ status: 201, data: null, error: null })
  })

  it('upsert merges or ignores on the named columns; ignored rows are not returned', async () => {
    const a = await lease()
    await sb.client.from('charges').insert(charge(a.lease.id, 5, 'k'))
    const ignored = await sb.client.from('charges').upsert([charge(a.lease.id, 99, 'k'), charge(a.lease.id, 7, 'k2')], { onConflict: 'idempotency_key', ignoreDuplicates: true }).select('idempotency_key')
    expect(ignored.data).toEqual([{ idempotency_key: 'k2' }])
    const merged = await sb.client.from('charges').upsert(charge(a.lease.id, 99, 'k'), { onConflict: 'idempotency_key' }).select('amount').single()
    expect(merged.data).toEqual({ amount: 99 })
  })

  it('update and delete return the affected rows, and a failed single() rolls the write back', async () => {
    await sb.client.from('tenants').insert([{ name: 'a' }, { name: 'b' }])
    const two = await sb.client.from('tenants').update({ notes: 'x' }).in('name', ['a', 'b']).select('name').single()
    expect(two.error?.code).toBe('PGRST116')
    expect((await sb.client.from('tenants').select('name').eq('notes', 'x')).data).toEqual([])
    const one = await sb.client.from('tenants').update({ notes: 'x' }).eq('name', 'a').select('name, notes').single()
    expect(one.data).toEqual({ name: 'a', notes: 'x' })
    expect(await sb.client.from('tenants').delete().eq('name', 'a')).toMatchObject({ status: 204, error: null })
    expect((await sb.client.from('tenants').select('name')).data).toEqual([{ name: 'b' }])
  })

  it('refuses an unfiltered update or delete, as Supabase does', async () => {
    expect((await sb.client.from('tenants').delete()).error).toMatchObject({ code: '21000' })
    expect((await sb.client.from('tenants').update({ notes: 'x' })).error).toMatchObject({ code: '21000' })
  })

  it('runs as service_role: ledger tables refuse a direct write', async () => {
    const { data } = await sb.client.from('gl_entities').insert({ name: 'Sample LLC', accounting_basis: 'accrual' }).select().single()
    const direct = await sb.client.from('gl_journal_entries').insert({ entity_id: data!.id, entry_date: '2026-01-01', memo: 'x', source: 'manual', posted_by: 'x' })
    expect(direct.error).not.toBeNull()
  })
})

describe('functions and commit-time rules', () => {
  async function books() {
    const e = await sb.client.from('gl_entities').insert({ name: 'Sample LLC', accounting_basis: 'accrual', ledger_start_date: '2026-01-01' }).select().single()
    expect(e.error).toBeNull()
    const accts = await sb.client.from('gl_accounts').insert([
      { entity_id: e.data!.id, number: '1000', qb_name: 'Cash', account_type: 'asset' },
      { entity_id: e.data!.id, number: '3000', qb_name: 'Equity', account_type: 'equity' },
    ]).select('id, number').order('number')
    expect(accts.error).toBeNull()
    return { entity: e.data!.id as string, cash: accts.data![0].id as string, equity: accts.data![1].id as string }
  }
  const post = (b: Awaited<ReturnType<typeof books>>, credit: number) => sb.client.rpc('gl_post_entry', {
    p_entity_id: b.entity, p_entry_date: '2026-01-15', p_memo: 'Test', p_source: 'manual', p_posted_by: 'admin@example.com',
    p_lines: [{ account_id: b.cash, debit_cents: 500, credit_cents: 0 }, { account_id: b.equity, debit_cents: 0, credit_cents: credit }],
  })

  it('posts a balanced entry, returning the scalar, and leaves nothing behind when it is not balanced', async () => {
    const b = await books()
    const ok = await post(b, 500)
    expect(ok.error).toBeNull()
    expect(ok.data).toMatch(/^[0-9a-f-]{36}$/)
    expect((await post(b, 400)).error).not.toBeNull()
    const lines = await sb.client.from('gl_journal_lines').select('debit_cents, credit_cents, gl_journal_entries!inner(entry_date)').lte('gl_journal_entries.entry_date', '2026-12-31')
    expect(lines.data).toHaveLength(2)
  })

  it('surfaces an error raised only at COMMIT, then keeps working', async () => {
    await sb.pg.exec(`CREATE TABLE IF NOT EXISTS zz_commit (id int);
      CREATE OR REPLACE FUNCTION zz_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'gl: refused at commit'; END $$;
      DROP TRIGGER IF EXISTS zz ON zz_commit;
      CREATE CONSTRAINT TRIGGER zz AFTER INSERT ON zz_commit DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zz_refuse();`)
    await sb.local.adapter.reloadSchema()
    expect((await sb.client.from('zz_commit').insert({ id: 1 }).select()).error).toMatchObject({ code: 'P0001', message: 'gl: refused at commit' })
    expect((await sb.client.from('zz_commit').select('*')).data).toEqual([])
    await sb.pg.exec('DROP TABLE zz_commit; DROP FUNCTION zz_refuse()')
    await sb.local.adapter.reloadSchema()
  })

  it('void functions, set-returning functions with filters, and defaults', async () => {
    await sb.pg.exec(`CREATE OR REPLACE FUNCTION zz_void() RETURNS void LANGUAGE sql AS 'SELECT 1';
      CREATE OR REPLACE FUNCTION zz_rows(n int, label text DEFAULT 'r') RETURNS TABLE (i int, name text) LANGUAGE sql AS 'SELECT g, label || g FROM generate_series(1, n) g';`)
    await sb.local.adapter.reloadSchema()
    expect(await sb.client.rpc('zz_void')).toMatchObject({ status: 204, data: null, error: null })
    expect((await sb.client.rpc('zz_rows', { n: 3 }).gt('i', 1).order('i', { ascending: false })).data).toEqual([{ i: 3, name: 'r3' }, { i: 2, name: 'r2' }])
    expect((await sb.client.rpc('zz_rows', { n: 1, label: 'x' }).single()).data).toEqual({ i: 1, name: 'x1' })
    await sb.pg.exec('DROP FUNCTION zz_void(); DROP FUNCTION zz_rows(int, text)')
    await sb.local.adapter.reloadSchema()
  })
})

describe('the real app on top', () => {
  it('serves admin routes through createApp, and refuses strangers', async () => {
    const created = await sb.request('/api/properties', { body: { name: 'Sample Park', address: '1 Sample Way', city: 'Sampleton', state: 'OH', property_type: 'industrial' } })
    expect(created.status).toBe(201)
    const list = await (await sb.request('/api/properties?q=sample')).json() as { total: number; data: { name: string }[] }
    expect(list).toMatchObject({ total: 1, data: [{ name: 'Sample Park' }] })
    expect((await (await sb.request('/api/properties?offset=50')).json())).toEqual({ data: [], total: 1 })
    expect((await sb.request('/api/properties', { admin: null })).status).toBe(401)
    expect((await sb.request('/api/properties', { admin: { id: 'b0000000-0000-4000-8000-000000000001', email: 'stranger@example.com' } })).status).toBe(403)
  })

  it('refuses any other address', async () => {
    await expect(fetch('https://example.com/')).rejects.toThrow(/blocked/)
  })
})
