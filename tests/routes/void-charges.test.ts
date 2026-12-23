/// <reference types="node" />
// Voiding charges through the real app on the real schema (every migration, PGlite).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ledgerToday } from '../../server/lib/gl'
import { correctionKey } from '../../src/pages/billing/void-helpers'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

vi.mock('../../server/lib/rate-limit', () => ({ checkRateLimit: async () => ({ allowed: true, retryAfterMs: 0 }) }))

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase({ LATE_FEES_ENABLED: 'true' } as never) }, 120_000)
afterAll(() => sb.stop())
beforeEach(async () => { await sb.reset(); vi.spyOn(console, 'error').mockImplementation(() => {}) })

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are asserted field by field
type J = any
const call = async (path: string, init?: Parameters<PgliteSupabase['request']>[1]): Promise<J> => {
  const res = await sb.request(path, init)
  return { ...((await res.json()) as object), status: res.status }
}
const sql = async <T = Record<string, unknown>>(q: string) => (await sb.pg.query<T>(q)).rows
const uuid = () => crypto.randomUUID()
const today = ledgerToday()
const day = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10)
const month = (back: number) => { const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - back, 1)); return d.toISOString().slice(0, 10) }
const monthEnd = (first: string) => new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)), 0)).toISOString().slice(0, 10)
const START = month(3)

type Co = { entity: string; property: string; unit: string; lease: string; other: string; acct: Record<string, string> }
/** A company whose books start three months ago, with two leases at 1,000 a month. */
async function company(basis: 'accrual' | 'cash' = 'accrual'): Promise<Co> {
  const co: Co = { entity: uuid(), property: uuid(), unit: uuid(), lease: uuid(), other: uuid(), acct: {} }
  const names = [['Checking', 'asset'], ['Receivable', 'asset'], ['Undeposited', 'asset'], ['Deposits', 'liability'], ['Prepaid', 'liability'], ['Equity', 'equity'], ['Rent', 'income'], ['Other', 'income']]
  for (const [n] of names) co.acct[n] = uuid()
  const [t1, t2, u2] = [uuid(), uuid(), uuid()]
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${co.entity}', 'Sample ${co.entity.slice(0, 4)} LLC', '${basis}');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ${names.map(([n, t]) => `('${co.acct[n]}', '${co.entity}', '${n}', '${t}')`).join(',')};
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ${[['ar', 'Receivable'], ['undeposited_funds', 'Undeposited'], ['security_deposit', 'Deposits'], ['prepaid_rent', 'Prepaid'], ['rent', 'Rent'], ['late_fee', 'Other'], ['other', 'Other'], ['cam_estimate', 'Other']].map(([r, a]) => `('${co.entity}', '${r}', '${co.acct[a]}', 't')`).join(',')};
    INSERT INTO gl_account_roles (entity_id, role, account_id, updated_by) VALUES ('${co.entity}', 'deposits_held', '${co.acct.Deposits}', 't');
    INSERT INTO properties (id, name, address, city, state, zip, gl_entity_id) VALUES ('${co.property}', 'Sample Park', '1 Sample Way', 'Sampleton', 'OH', '43001', '${co.entity}');
    INSERT INTO units (id, property_id, suite, sf) VALUES ('${co.unit}', '${co.property}', 'A', 1000), ('${u2}', '${co.property}', 'B', 1000);
    INSERT INTO tenants (id, name) VALUES ('${t1}', 'Harbor Tile'), ('${t2}', 'Quarry Print');
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly) VALUES
      ('${co.lease}', '${co.unit}', '${t1}', 'active', '2020-01-01', '2035-12-31', 1000), ('${co.other}', '${u2}', '${t2}', 'active', '2020-01-01', '2035-12-31', 1000);
    SELECT gl_post_opening_balance('${co.entity}', '${START}', '[{"account_id":"${co.acct.Checking}","debit_cents":1000000},{"account_id":"${co.acct.Equity}","credit_cents":1000000}]', 't');
    SELECT gl_confirm_ar_tieout('${co.entity}', 't');`)
  return co
}
async function charge(lease: string, on: string, amount: number, over: Record<string, unknown> = {}): Promise<string> {
  const { data, error } = await sb.client.from('charges').insert({ lease_id: lease, amount, idempotency_key: uuid(), charge_date: on, due_date: on, period_start: on, period_end: on, type: 'rent', source: 'manual', ...over }).select('id').single()
  if (error) throw new Error(error.message)
  return data.id as string
}
const pay = async (lease: string, on: string, amount: number) => { const r = await call('/api/payments', { body: { lease_id: lease, payment_date: on, amount, method: 'check' } }); expect(r.status).toBe(201); return r.data.id as string }
const look = (charge_ids: string[], late_fee_ids: string[] = []) => call('/api/charges/void/preview', { body: { charge_ids, late_fee_ids } })
const confirm = (charge_ids: string[], token: string, late_fee_ids: string[] = [], reason = 'Left in October') => call('/api/charges/void', { body: { charge_ids, late_fee_ids, token, reason } })
/** Preview, then void. */
async function take(ids: string[], fees: string[] = []) {
  const p = await look(ids, fees)
  expect(p.status, JSON.stringify(p)).toBe(200)
  return { ...(await confirm(ids, p.data.token, fees)), preview: p.data }
}
const owes = async (lease: string) => Number((await sql<{ b: string }>(`SELECT balance AS b FROM ar_ledger WHERE lease_id = '${lease}'`))[0].b)
const live = async () => Number((await sql<{ n: string }>(`SELECT count(*) AS n FROM charges WHERE voided_at IS NULL`))[0].n)
const bal = async (co: Co, name: string, on = today) => Number((await sql<{ b: string }>(`SELECT gl_account_balance('${co.entity}', '${co.acct[name]}', '${on}') AS b`))[0].b)
async function post(co: Co, through = today) {
  const url = `/api/gl/entities/${co.entity}/ar/run`
  const plan = await call(url, { body: { through } })
  expect(plan.data?.errors, JSON.stringify(plan)).toEqual([])
  const done = await call(url, { body: { through, apply: true, expected_plan_hash: plan.data.plan_hash } })
  expect(done.status, JSON.stringify(done)).toBeLessThan(300)
  expect((await call(url, { body: { through } })).data.items).toEqual([])
}
/** Locked as the owner: the lock itself has its own rules and tests. */
const lockMonth = (co: Co, first: string) => sb.pg.exec(`SET session_replication_role = replica; INSERT INTO gl_periods (entity_id, period_start, status, locked_at, locked_by) VALUES ('${co.entity}', '${first}', 'locked', now(), 't') ON CONFLICT (entity_id, period_start) DO UPDATE SET status = 'locked', locked_at = now(), locked_by = 't'; SET session_replication_role = DEFAULT;`)
const cron = async (path: string) => { const r = await call(`/api/cron/${path}`, { method: 'POST', body: {}, admin: null, headers: { Authorization: 'Bearer local-cron-secret' } }); return r }

describe('one charge', () => {
  it('previews the balance, voids it now, and keeps who, when and why', async () => {
    const co = await company()
    await charge(co.lease, month(1), 1000)
    const id = await charge(co.lease, today, 250.5, { type: 'other', description: 'Key replacement' })
    const p = (await look([id])).data
    expect(p).toMatchObject({ balance_before_cents: 125050, balance_after_cents: 100000, paid_cents: 0, can_void: true, late_fees: [], today })
    expect(p.charges[0]).toMatchObject({ books: 'not_posted', comes_off: null, amount_cents: 25050, problem: null })
    expect(await live()).toBe(2) // looking changes nothing
    const done = await confirm([id], p.token, [], '  Billed twice ')
    expect(done).toMatchObject({ status: 200, data: { voided: 1, balance_cents: 100000 } })
    expect(await owes(co.lease)).toBe(1000)
    const row = (await call(`/api/charges?lease_id=${co.lease}`)).data.find((c: J) => c.id === id)
    expect(row).toMatchObject({ amount: 250.5, void_reason: 'Billed twice' })
    expect([row.charge_voids].flat()[0]).toEqual({ voided_by: 'admin@example.com' })
    expect(await sql(`SELECT gl_central_date(voided_at) = gl_today() AS now, voided_at <= now() AS past FROM charges WHERE id = '${id}'`)).toEqual([{ now: true, past: true }])
  })
  it('refuses a second void, a missing reason, an unknown charge and a wrong body', async () => {
    const co = await company()
    const id = await charge(co.lease, today, 10)
    const token = (await look([id])).data.token
    expect((await confirm([id], token, [], '   ')).status).toBe(422)
    expect((await confirm([id], token, [], 'x'.repeat(501))).status).toBe(422)
    expect((await confirm([id], token)).status).toBe(200)
    const again = await confirm([id], token)
    expect(again).toMatchObject({ status: 409, error: 'this charge is already voided. Nothing was changed' })
    expect((await look([id])).data).toMatchObject({ can_void: false, charges: [{ problem: { message: expect.stringMatching(/^Already voided on /) } }] })
    expect((await look([uuid()])).status).toBe(404)
    for (const body of [{}, { charge_ids: [] }, { charge_ids: ['x'] }, { charge_ids: [id], voided_at: '2020-01-01' }]) expect((await call('/api/charges/void/preview', { body })).status).toBe(422)
    expect((await call('/api/charges/void', { body: { charge_ids: [id], token, reason: 'x', voided_at: '2020-01-01' } })).status).toBe(422)
  })
  it('refuses anyone who is not an admin', async () => {
    const co = await company()
    const id = await charge(co.lease, today, 10)
    const token = (await look([id])).data.token
    for (const admin of [null, { id: uuid(), email: 'tenant@example.com' }]) {
      expect([401, 403]).toContain((await call('/api/charges/void/preview', { admin, body: { charge_ids: [id] } })).status)
      expect([401, 403]).toContain((await call('/api/charges/void', { admin, body: { charge_ids: [id], token, reason: 'x' } })).status)
    }
    expect(await live()).toBe(1)
  })
  it('cannot be undone, changed or deleted afterwards, and its record cannot either', async () => {
    const co = await company()
    const id = await charge(co.lease, today, 10)
    await take([id])
    await expect(sb.pg.exec(`UPDATE charges SET voided_at = NULL, void_reason = NULL WHERE id = '${id}'`)).rejects.toThrow(/that is final/)
    await expect(sb.pg.exec(`UPDATE charges SET void_reason = 'other' WHERE id = '${id}'`)).rejects.toThrow(/that is final/)
    await expect(sb.pg.exec(`DELETE FROM charges WHERE id = '${id}'`)).rejects.toThrow()
    await expect(sb.pg.exec(`UPDATE charge_voids SET voided_by = 'x'`)).rejects.toThrow()
    await expect(sb.pg.exec(`DELETE FROM charge_voids`)).rejects.toThrow()
    const keep = await charge(co.lease, today, 5)
    await expect(sb.pg.exec(`INSERT INTO charge_voids VALUES ('${keep}', '${uuid()}', '${co.lease}', 'x', 'x', now())`)).rejects.toThrow(/written together/)
  })
})

describe('several at once', () => {
  it('voids everything billed after the tenant left', async () => {
    const co = await company()
    await charge(co.lease, month(2), 1000)
    const after = [await charge(co.lease, month(1), 1000), await charge(co.lease, month(0), 1000)]
    const r = await take(after)
    expect(r).toMatchObject({ status: 200, data: { voided: 2, balance_cents: 100000 } })
    expect(await sql('SELECT count(DISTINCT batch_id)::int AS n, count(*)::int AS rows FROM charge_voids')).toEqual([{ n: 1, rows: 2 }])
  })
  it('all or nothing: one that must be undone elsewhere stops the rest', async () => {
    const co = await company()
    const ok = await charge(co.lease, today, 10)
    const cam = await charge(co.lease, today, 20, { type: 'cam_true_up' })
    const p = (await look([ok, cam])).data
    expect(p.can_void).toBe(false)
    expect(await confirm([ok, cam], p.token)).toMatchObject({ status: 422, error: expect.stringContaining('true-up') })
    expect(await live()).toBe(2)
  })
  it('refuses charges of two leases together', async () => {
    const co = await company()
    const ids = [await charge(co.lease, today, 10), await charge(co.other, today, 10)]
    expect(await look(ids)).toMatchObject({ status: 422, error: expect.stringContaining('different leases') })
    expect((await confirm(ids, 'a'.repeat(32))).status).toBe(422)
    expect(await live()).toBe(2)
  })
  it('takes a charge named twice once', async () => {
    const co = await company()
    const id = await charge(co.lease, today, 10)
    expect(await take([id, id])).toMatchObject({ status: 200, data: { voided: 1 } })
  })
})

describe('what has to be undone elsewhere', () => {
  const refused = async (ids: string[], words: RegExp, page: string) => {
    const p = (await look(ids)).data
    const all = [...p.problems, ...p.charges.map((c: J) => c.problem).filter(Boolean)]
    expect(all).toEqual([{ message: expect.stringMatching(words), page }])
    expect(p.can_void).toBe(false)
    const before = await live()
    expect(await confirm(ids, p.token)).toMatchObject({ status: 422, error: expect.stringMatching(words) })
    expect(await live()).toBe(before)
  }
  it('a repair charged from a work order', async () => {
    const co = await company()
    const wo = await call('/api/work-orders', { body: { request_id: uuid(), property_id: co.property, unit_id: co.unit, lease_id: co.lease, title: 'Sink', description: 'Leak', category: 'plumbing', urgency: 'routine' } })
    expect(wo.status, JSON.stringify(wo)).toBe(201)
    const id = wo.data.id
    for (const body of [{ version: 1, status: 'assigned', assignee: 'Our crew', payer: 'tenant' }, { version: 2, status: 'done' }]) expect((await call(`/api/work-orders/${id}/update`, { body })).status).toBeLessThan(300)
    const made = await call(`/api/work-orders/${id}/charge`, { body: { attempt: 1, lease_id: co.lease, amount: '10.00', due_date: today, description: 'Sink', over_cost_reason: 'Agreed' } })
    expect(made.status, JSON.stringify(made)).toBe(201)
    await refused([made.data.charge_id], /charged from a work order/, '/work-orders')
  })
  it('a CAM true-up', async () => { const co = await company(); await refused([await charge(co.lease, today, 20, { type: 'cam_true_up' })], /true-up/, '/cam') })
  it('a charge the QuickBooks balance already settles, but not one after it', async () => {
    const co = await company()
    const old = await charge(co.lease, day(40), 100), later = await charge(co.lease, day(5), 100)
    await sb.pg.exec(`SET session_replication_role = replica; INSERT INTO balance_forwards (lease_id, as_of, qb_balance, app_balance, amount, created_by) VALUES ('${co.lease}', '${day(40)}', 300, 100, 200, 't'); SET session_replication_role = DEFAULT;`)
    await refused([old], /brought over from QuickBooks/, '/books/balance-forward')
    expect(await take([later])).toMatchObject({ status: 200, preview: { balance_before_cents: 40000, balance_after_cents: 30000 } })
  })
  it.each(['pending', 'processing', 'requires_action'])('while an online payment is %s; once it settles the void goes through', async (stripe_status) => {
    const co = await company()
    const id = await charge(co.lease, today, 100)
    const { data } = await sb.client.from('payments').insert({ lease_id: co.lease, payment_date: today, amount: 100, method: 'ach_stripe', stripe_status }).select('id').single()
    await refused([id], /still on its way/, '/payments')
    await sb.client.from('payments').update({ stripe_status: 'succeeded' }).eq('id', data!.id)
    expect(await take([id])).toMatchObject({ status: 200, preview: { paid_cents: 10000, balance_after_cents: -10000 } })
  })
})

describe('something changed since the preview', () => {
  it.each([
    ['a payment came in', async (co: Co) => { await pay(co.lease, today, 40) }],
    ['another charge was added', async (co: Co) => { await charge(co.lease, today, 5) }],
    ['the charge was posted', async (co: Co) => { await post(co) }],
  ])('%s: nothing is voided', async (_, change) => {
    const co = await company()
    const id = await charge(co.lease, today, 100)
    const { token } = (await look([id])).data
    await change(co)
    expect(await confirm([id], token)).toMatchObject({ status: 409, error: expect.stringContaining('changed since you looked') })
    expect(await sql('SELECT 1 FROM charge_voids')).toEqual([])
    expect((await take([id])).status).toBe(200)
  })
  it('two people at once: one voids, the other is told', async () => {
    const co = await company()
    const id = await charge(co.lease, today, 100)
    const { token } = (await look([id])).data
    const out = await Promise.all([confirm([id], token), confirm([id], token)])
    expect(out.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await sql('SELECT 1 AS n FROM charge_voids')).toHaveLength(1)
  })
})

describe('the books', () => {
  it('accrual: a posted charge is reversed on the void date and the month it was billed in keeps it', async () => {
    const co = await company()
    const id = await charge(co.lease, month(1), 1000)
    await post(co)
    const p = (await look([id])).data
    expect(p.charges[0]).toMatchObject({ books: 'posted', posted_on: month(1), comes_off: today })
    expect((await confirm([id], p.token)).status).toBe(200)
    await post(co)
    expect([await bal(co, 'Rent', monthEnd(month(1))), await bal(co, 'Rent'), await bal(co, 'Receivable')]).toEqual([-100000, 0, 0])
    expect(await sql(`SELECT entry_date::text AS d FROM gl_journal_entries WHERE source = 'reversal'`)).toEqual([{ d: today }])
  })
  it('a locked month never changes: the charge comes off in this month', async () => {
    const co = await company()
    const id = await charge(co.lease, month(1), 1000)
    await post(co)
    await lockMonth(co, month(1))
    const entries = () => sql(`SELECT id, entry_date, memo FROM gl_journal_entries WHERE entry_date <= '${monthEnd(month(1))}' ORDER BY id`)
    const before = await entries()
    expect((await take([id])).preview.charges[0].comes_off).toBe(today)
    await post(co)
    expect(await entries()).toEqual(before)
    expect([await bal(co, 'Rent', monthEnd(month(1))), await bal(co, 'Rent')]).toEqual([-100000, 0])
  })
  it('with this month locked too, it waits for the first day of the next open one', async () => {
    const co = await company()
    const id = await charge(co.lease, month(0), 1000)
    await post(co)
    const { token } = (await look([id])).data
    await lockMonth(co, month(0))
    expect((await confirm([id], token)).status).toBe(409) // the date it comes off changed
    expect((await take([id])).preview.charges[0].comes_off).toBe(month(-1))
    expect((await call(`/api/gl/entities/${co.entity}/ar/run`, { body: { through: today } })).data.items).toEqual([])
    expect(await bal(co, 'Rent')).toBe(-100000)
  })
  it('never posted: a run through today leaves it out, and a run through last month shows it there and takes it off now', async () => {
    for (const first of [today, monthEnd(month(1))]) {
      const co = await company()
      const id = await charge(co.lease, month(1), 1000)
      expect((await take([id])).preview.charges[0].books).toBe('not_posted')
      await post(co, first)
      await post(co)
      expect([await bal(co, 'Rent'), await bal(co, 'Receivable')]).toEqual([0, 0])
    }
  })
  it('accrual, paid: the money becomes a credit, or pays what else is owed', async () => {
    const co = await company()
    const paid = await charge(co.lease, month(1), 1000)
    await pay(co.lease, day(2), 1000)
    const next = await charge(co.lease, today, 300)
    await post(co)
    const r = await take([paid])
    expect(r.preview).toMatchObject({ paid_cents: 100000, balance_before_cents: 30000, balance_after_cents: -70000 })
    await post(co)
    expect(await owes(co.lease)).toBe(-700)
    expect([await bal(co, 'Receivable'), await bal(co, 'Undeposited'), await bal(co, 'Rent')]).toEqual([-70000, 100000, -30000])
    expect((await look([next])).data.charges[0].paid_cents).toBe(30000)
  })
  it('cash, paid: income moves to prepaid rent on the void date, and the cash stays', async () => {
    const co = await company('cash')
    const paid = await charge(co.lease, month(1), 1000)
    await pay(co.lease, month(1), 1000)
    await post(co)
    expect(await bal(co, 'Rent')).toBe(-100000)
    const r = await take([paid])
    expect(r.preview.charges[0]).toMatchObject({ books: 'posted', comes_off: today, paid_cents: 100000 })
    await post(co)
    expect([await bal(co, 'Rent', monthEnd(month(1))), await bal(co, 'Rent'), await bal(co, 'Prepaid'), await bal(co, 'Undeposited')]).toEqual([-100000, 0, -100000, 100000])
  })
  it('cash, unpaid: nothing was in the books and nothing is', async () => {
    const co = await company('cash')
    const id = await charge(co.lease, month(1), 1000)
    await post(co)
    await take([id]); await post(co)
    expect([await bal(co, 'Rent'), await bal(co, 'Prepaid'), await bal(co, 'Receivable')]).toEqual([0, 0, 0])
  })
  it('a property with no company in the books', async () => {
    const co = await company()
    await sb.pg.exec(`SET session_replication_role = replica; UPDATE properties SET gl_entity_id = NULL; SET session_replication_role = DEFAULT;`)
    const id = await charge(co.lease, today, 10)
    expect((await take([id])).preview).toMatchObject({ entity_id: null, charges: [{ books: 'no_company', comes_off: null }] })
  })
})

describe('a deposit charge', () => {
  it.each(['accrual', 'cash'] as const)('%s: a paid deposit stops being held and becomes a credit', async (basis) => {
    const co = await company(basis)
    const id = await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    await pay(co.lease, month(1), 500)
    await post(co)
    expect(await bal(co, 'Deposits')).toBe(-50000)
    const r = await take([id])
    expect(r.preview.notes.join(' ')).toContain('no longer held as a deposit')
    await post(co)
    expect(await bal(co, 'Deposits')).toBe(0)
    expect(await bal(co, basis === 'cash' ? 'Prepaid' : 'Receivable')).toBe(-50000)
  })
  it.each(['accrual', 'cash'] as const)('%s: refused once the deposit was refunded, because posting would stop for the whole company', async (basis) => {
    const co = await company(basis)
    const id = await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    await pay(co.lease, month(1), 500)
    await post(co)
    const { error } = await sb.client.rpc('deposit_record', { p_id: uuid(), p_lease_id: co.lease, p_kind: 'refunded', p_event_date: day(1), p_cents: 50000, p_account_id: co.acct.Checking, p_to_lease_id: null, p_reference: null, p_memo: null, p_separate_reason: null, p_by: 't' })
    expect(error).toBeNull()
    const p = (await look([id])).data
    expect(p.problems).toEqual([{ message: expect.stringContaining('already refunded'), page: '/books/deposits' }])
    expect((await confirm([id], p.token)).status).toBe(422)
    await post(co)
  })
  it('cash: refused while the tenant still owes back a refunded deposit, because nothing would ask for it any more', async () => {
    const co = await company('cash')
    const owed = uuid()
    await sb.pg.exec(`INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ('${owed}', '${co.entity}', 'Due from tenants', 'asset')`)
    const id = await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    const check = await pay(co.lease, month(1), 500)
    await post(co)
    expect((await sb.client.rpc('deposit_record', { p_id: uuid(), p_lease_id: co.lease, p_kind: 'refunded', p_event_date: day(1), p_cents: 50000, p_account_id: co.acct.Checking, p_to_lease_id: null, p_reference: null, p_memo: null, p_separate_reason: null, p_by: 't' })).error).toBeNull()
    expect((await call(`/api/payments/${check}/return`, { body: { returned_on: today, reason: 'Insufficient funds', owe_back_account_id: owed } })).status).toBe(201)
    for (const posted of [false, true]) {
      if (posted) await post(co)
      const p = (await look([id])).data
      expect(p.problems).toEqual([{ message: expect.stringContaining('the payment behind it came back'), page: '/books/deposits' }])
      expect((await confirm([id], p.token)).status).toBe(422)
    }
    expect(await owes(co.lease)).toBe(500)
    await pay(co.lease, today, 500)
    await post(co)
    expect((await look([id])).data.problems).toEqual([{ message: expect.stringContaining('already refunded'), page: '/books/deposits' }])
  })
  it('cash: comes off once that refund was voided, because nothing is owed back any more', async () => {
    const co = await company('cash')
    const [owed, refund] = [uuid(), uuid()]
    await sb.pg.exec(`INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ('${owed}', '${co.entity}', 'Due from tenants', 'asset')`)
    const id = await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    const check = await pay(co.lease, month(1), 500)
    await post(co)
    expect((await sb.client.rpc('deposit_record', { p_id: refund, p_lease_id: co.lease, p_kind: 'refunded', p_event_date: day(1), p_cents: 50000, p_account_id: co.acct.Checking, p_to_lease_id: null, p_reference: null, p_memo: null, p_separate_reason: null, p_by: 't' })).error).toBeNull()
    expect((await call(`/api/payments/${check}/return`, { body: { returned_on: today, reason: 'Insufficient funds', owe_back_account_id: owed } })).status).toBe(201)
    await post(co)
    expect((await sb.client.rpc('deposit_void', { p_id: refund, p_void_date: today, p_reason: 'Refund check was stopped', p_by: 't' })).error).toBeNull()
    expect(await take([id])).toMatchObject({ status: 200, data: { balance_cents: 0 } })
    await post(co)
    expect(await sql(`SELECT gl_account_balance('${co.entity}', '${owed}', '${today}')::int AS owed`)).toEqual([{ owed: 0 }])
    expect([await bal(co, 'Deposits'), await bal(co, 'Prepaid'), await bal(co, 'Rent')]).toEqual([0, 0, 0])
  })
  // What the books hold is only as new as the last posting: a return or a void still to post has not left it yet.
  const refund = async (co: Co, cents: number) => expect((await sb.client.rpc('deposit_record', { p_id: uuid(), p_lease_id: co.lease, p_kind: 'refunded', p_event_date: day(1), p_cents: cents, p_account_id: co.acct.Checking, p_to_lease_id: null, p_reference: null, p_memo: null, p_separate_reason: null, p_by: 't' })).error).toBeNull()
  const REFUNDED = [{ message: expect.stringContaining('already refunded'), page: '/books/deposits' }]
  it('cash: refused when one of two checks behind a part-refunded deposit came back and that is not posted yet', async () => {
    const co = await company('cash')
    const owed = uuid()
    await sb.pg.exec(`INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ('${owed}', '${co.entity}', 'Due from tenants', 'asset')`)
    const id = await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    await pay(co.lease, month(1), 100)
    const check = await pay(co.lease, month(1), 300)
    await post(co)
    await refund(co, 20000)
    expect((await call(`/api/payments/${check}/return`, { body: { returned_on: today, reason: 'Insufficient funds', owe_back_account_id: owed } })).status).toBe(201)
    for (const posted of [false, true]) {
      if (posted) await post(co)
      const p = (await look([id])).data
      expect(p.problems, `posted ${posted}`).toEqual(REFUNDED)
      expect((await confirm([id], p.token)).status).toBe(422)
    }
  })
  it('cash: refused when an online payment behind a refunded deposit came back and nobody has said what happens to it', async () => {
    const co = await company('cash')
    const id = await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    const ach = uuid()
    await sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status) VALUES ('${ach}', '${co.lease}', '${month(1)}', 500, 'ach_stripe', 'succeeded')`)
    await post(co)
    await refund(co, 50000)
    await sb.pg.exec(`UPDATE payments SET stripe_status = 'returned' WHERE id = '${ach}'`)
    expect((await look([id])).data.problems).toEqual(REFUNDED)
  })
  it.each(['accrual', 'cash'] as const)('%s: while a refund stands neither of two deposit charges comes off; once it is voided both do', async (basis) => {
    const co = await company(basis)
    const [first, second] = [await charge(co.lease, month(1), 300, { type: 'security_deposit' }), await charge(co.lease, month(1), 300, { type: 'security_deposit' })]
    await pay(co.lease, month(1), 600)
    await post(co)
    const id = uuid()
    expect((await sb.client.rpc('deposit_record', { p_id: id, p_lease_id: co.lease, p_kind: 'refunded', p_event_date: day(1), p_cents: 30000, p_account_id: co.acct.Checking, p_to_lease_id: null, p_reference: null, p_memo: null, p_separate_reason: null, p_by: 't' })).error).toBeNull()
    for (const one of [first, second]) {
      const p = (await look([one])).data
      expect(p.problems).toEqual(REFUNDED)
      expect((await confirm([one], p.token)).status).toBe(422)
    }
    expect((await sb.client.rpc('deposit_void', { p_id: id, p_void_date: today, p_reason: 'Entered by mistake', p_by: 't' })).error).toBeNull()
    expect((await take([first])).status).toBe(200)
    expect((await take([second])).status).toBe(200)
    await post(co)
    expect(await bal(co, 'Deposits')).toBe(0)
  })
  it.each(['accrual', 'cash'] as const)('%s: refused while the online payment behind a refunded deposit is disputed', async (basis) => {
    const co = await company(basis)
    const id = await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    const ach = uuid()
    await sb.pg.exec(`INSERT INTO payments (id, lease_id, payment_date, amount, method, stripe_status) VALUES ('${ach}', '${co.lease}', '${month(1)}', 500, 'ach_stripe', 'succeeded')`)
    await post(co)
    await refund(co, 50000)
    await sb.pg.exec(`UPDATE payments SET stripe_status = 'disputed' WHERE id = '${ach}'`)
    const p = (await look([id])).data
    expect(p.problems).toEqual(REFUNDED)
    expect((await confirm([id], p.token)).status).toBe(422)
    await post(co)
  })
  it('cash: refused when an older charge entered after the refund makes the deposit look unpaid', async () => {
    const co = await company('cash')
    const id = await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    await pay(co.lease, month(1), 500)
    await post(co)
    await refund(co, 50000)
    await charge(co.lease, month(2), 500)
    expect((await look([id])).data.problems).toEqual(REFUNDED)
  })
  it.each(['accrual', 'cash'] as const)('%s: rent still comes off while a refund stands', async (basis) => {
    const co = await company(basis)
    await charge(co.lease, month(1), 500, { type: 'security_deposit' })
    await pay(co.lease, month(1), 500)
    await post(co)
    await refund(co, 50000)
    const rent = await charge(co.lease, today, 1000)
    expect((await take([rent])).status).toBe(200)
    await post(co)
  })
})

describe('late fees', () => {
  /** Rent due 50 days ago, and the fee the job charged for it 10 days ago. */
  async function withFee(co: Co, feeDay = 10, amount = 50) {
    return charge(co.lease, day(feeDay), amount, { type: 'late_fee', source: 'auto', idempotency_key: `late_fee_${co.lease}_x${feeDay}` })
  }
  it('offers the fee that only this charge caused, and takes it only when ticked', async () => {
    const co = await company()
    const id = await charge(co.lease, day(50), 1000)
    const fee = await withFee(co)
    const p = (await look([id])).data
    expect(p.late_fees).toEqual([{ id: fee, charge_date: day(10), amount_cents: 5000, ticked: false }])
    expect(p.balance_after_cents).toBe(5000)
    const q = (await look([id], [fee])).data
    expect(q).toMatchObject({ balance_after_cents: 0, late_fees: [{ id: fee, ticked: true }] })
    expect((await confirm([id], p.token, [fee])).status).toBe(409) // ticking is a new preview
    expect(await confirm([id], q.token, [fee])).toMatchObject({ status: 200, data: { voided: 2, balance_cents: 0 } })
  })
  it('does not offer it when other rent was overdue anyway, or this charge was not yet late', async () => {
    const co = await company()
    const id = await charge(co.lease, day(50), 1000)
    await charge(co.lease, day(60), 200)
    await withFee(co)
    expect((await look([id])).data.late_fees).toEqual([])
    const fresh = await charge(co.lease, day(20), 1000)
    expect((await look([fresh])).data.late_fees).toEqual([])
    expect((await look([id], [fresh])).status).toBe(409)
  })
  it('offers a fee that an offered fee caused in turn', async () => {
    const co = await company()
    const id = await charge(co.lease, day(80), 1000)
    const one = await withFee(co, 45)
    const two = await withFee(co, 10)
    expect((await look([id])).data.late_fees.map((f: J) => f.id)).toEqual([one, two])
  })
  it('a voided fee stays off: the late-fee job does not charge that month again', async () => {
    const co = await company()
    await charge(co.lease, day(50), 1000)
    await charge(co.other, day(50), 10); await pay(co.other, day(1), 10) // the payments feed is live
    expect(await cron('delinquency-check')).toMatchObject({ late_fees_posted: 1 })
    const [fee] = await sql<{ id: string }>(`SELECT id FROM charges WHERE type = 'late_fee'`)
    expect((await take([fee.id])).status).toBe(200)
    expect(await cron('delinquency-check')).toMatchObject({ late_fees_posted: 0 })
    expect(await owes(co.lease)).toBe(1000)
  })
})

describe('billing', () => {
  const bill = async (first: string) => cron(`monthly-billing?year=${first.slice(0, 4)}&month=${Number(first.slice(5, 7))}`)
  it('neither the next run nor a catch-up run bills a voided month again', async () => {
    const co = await company()
    for (const m of [month(1), month(0)]) expect((await bill(m)).posted, m).toBe(2)
    const rows = await sql<{ id: string }>(`SELECT id FROM charges WHERE lease_id = '${co.lease}' ORDER BY charge_date`)
    const r = await take(rows.map((x) => x.id))
    expect(r.status).toBe(200)
    expect(r.preview.notes.join(' ')).toContain('This lease is still active')
    for (const m of [month(0), month(1), month(0)]) expect(await bill(m)).toMatchObject({ posted: 0, voidedSkipped: 1 })
    expect(await owes(co.lease)).toBe(0)
    expect(await owes(co.other)).toBe(2000)
    const gaps = await call('/api/reports/billing-gaps')
    expect(gaps.gaps.filter((g: J) => g.lease_id === co.lease && g.period >= month(1).slice(0, 7))).toEqual([])
  })
  it('a corrected amount is a new manual charge for the same month', async () => {
    const co = await company()
    await bill(month(0))
    const [c] = await sql<{ id: string }>(`SELECT id FROM charges WHERE lease_id = '${co.lease}'`)
    await take([c.id])
    expect((await call('/api/charges', { body: { lease_id: co.lease, charge_date: month(0), due_date: month(0), period_start: month(0), period_end: monthEnd(month(0)), type: 'rent', amount: 400 } })).status).toBe(201)
    expect(await bill(month(0))).toMatchObject({ posted: 0 })
    expect(await owes(co.lease)).toBe(400)
  })
  it('the corrected amount cannot be billed twice for one voided charge, even from two windows; a locked month stays as it was', async () => {
    const co = await company()
    const id = await charge(co.lease, month(1), 1000)
    await post(co)
    await lockMonth(co, month(1))
    await sb.pg.exec(`UPDATE leases SET status = 'expired', end_date = '${monthEnd(month(1))}' WHERE id = '${co.lease}'`)
    await take([id])
    const again = (amount: number) => call('/api/charges', { body: { lease_id: co.lease, charge_date: month(1), due_date: month(1), period_start: month(1), period_end: monthEnd(month(1)), type: 'rent', amount, idempotency_key: correctionKey(id) } })
    expect((await again(850)).status).toBe(201)
    expect(await again(850)).toMatchObject({ status: 409, error: expect.stringContaining('already added') })
    expect((await again(900)).status).toBe(409)
    expect(await owes(co.lease)).toBe(850)
    await post(co)
    expect([await bal(co, 'Rent', monthEnd(month(1))), await bal(co, 'Rent'), await bal(co, 'Receivable')]).toEqual([-100000, -85000, 85000])
  })
  it('autopay does not collect a voided month', async () => {
    const co = await company()
    await bill(month(0))
    const [c] = await sql<{ id: string }>(`SELECT id FROM charges WHERE lease_id = '${co.lease}'`)
    await take([c.id])
    const { data } = await sb.client.rpc('reserve_autopay_payment', { p_lease_id: co.lease, p_period_start: month(0), p_period_end: monthEnd(month(0)), p_payment_date: today })
    expect(data).toMatchObject({ outcome: 'nothing_due' })
  })
})

describe('everywhere else', () => {
  it('no signed-in tenant can read the reason, even if the row rules let them read the charge', async () => {
    const co = await company()
    await take([await charge(co.lease, today, 10)])
    const uid = uuid()
    // Today a tenant's own login reads no charge at all, only because leases and tenants have no row rule for them.
    await sb.pg.exec(`INSERT INTO auth.users (id, email) VALUES ('${uid}', 'tenant@example.com'); UPDATE tenants SET auth_user_id = '${uid}' WHERE id = (SELECT tenant_id FROM leases WHERE id = '${co.lease}');
      CREATE POLICY t_leases ON leases FOR SELECT USING (true); CREATE POLICY t_tenants ON tenants FOR SELECT USING (true);`)
    const asTenant = (cols: string) => sb.pg.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub = '${uid}'`); return (await tx.query(`SELECT ${cols} FROM charges`)).rows })
    try {
      expect(await asTenant('type, amount::float AS amount')).toEqual([{ type: 'rent', amount: 10 }])
      await expect(asTenant('void_reason')).rejects.toThrow(/permission denied/)
      await expect(asTenant('*')).rejects.toThrow(/permission denied/)
    } finally { await sb.pg.exec('DROP POLICY t_leases ON leases; DROP POLICY t_tenants ON tenants') }
  })
  it('leaves the statement, the aging and the tenant\'s own list', async () => {
    const co = await company()
    const id = await charge(co.lease, day(40), 1000)
    await charge(co.lease, day(3), 20)
    await take([id])
    expect((await call(`/api/statements/lease/${co.lease}?start=${day(60)}&end=${today}`)).data.statement.closingCents).toBe(2000)
    const aging = await call('/api/reports/ar-aging')
    expect(JSON.stringify(aging)).not.toContain('1000')
  })
  it('a returned payment that had paid it leaves nothing overdue', async () => {
    const co = await company()
    const id = await charge(co.lease, day(50), 1000)
    const p = await pay(co.lease, day(45), 1000)
    await charge(co.other, day(50), 10); await pay(co.other, day(1), 10)
    expect((await call(`/api/payments/${p}/return`, { body: { returned_on: day(2), reason: 'Insufficient funds' } })).status).toBe(201)
    await take([id])
    expect(await owes(co.lease)).toBe(0)
    expect(await cron('delinquency-check')).toMatchObject({ late_fees_posted: 0, delinquent_count: 0 })
  })
  it('warns when a CAM reconciliation counted the estimate', async () => {
    const co = await company()
    const id = await charge(co.lease, month(1), 100, { type: 'cam_estimate' })
    await sb.pg.exec(`SET session_replication_role = replica; INSERT INTO cam_reconciliations (lease_id, reconciliation_year, total_property_recoverable_expenses, tenant_pro_rata_share_pct, status) VALUES ('${co.lease}', ${month(1).slice(0, 4)}, 1, 1, 'billed'); SET session_replication_role = DEFAULT;`)
    expect((await look([id])).data.notes.join(' ')).toContain('reconciliation for that year already counted')
  })
})
