// At 7 pm in Chicago it is already tomorrow in UTC. The ledger's day is US Central (gl_today), so money dated by UTC is
// "in the future" and the ledger will not take it. Every date the app itself picks for money must be the Central one.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

vi.mock('../../server/lib/rate-limit', async (original) => ({ ...await original<object>(), checkRateLimit: async () => ({ allowed: true, retryAfterMs: 0 }) }))
const EVENING = new Date('2026-12-05T01:00:00Z') // Friday, December 4, 7:00 pm in Chicago
const [TODAY, TOMORROW] = ['2026-12-04', '2026-12-05']

let sb: PgliteSupabase
let local: typeof fetch
beforeAll(async () => {
  sb = await startPgliteSupabase({ LATE_FEES_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_invented' })
  local = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return url.startsWith('https://api.stripe.com/') ? Response.json({ id: 'pi_sample', object: 'payment_intent', status: 'processing' }) : local(input, init)
  }) as typeof fetch
}, 120_000)
afterAll(async () => { globalThis.fetch = local; await sb.stop() })
const id = (k: string) => `7${k}000000-0000-4000-8000-000000000001`
const [E, P, U, T, L] = ['e', 'b', 'c', 'd', '1'].map(id)
const A = (n: number) => `7a000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const rows = async <R = Record<string, unknown>>(q: string) => (await sb.pg.query<R>(q)).rows
const call = async (path: string, init?: Parameters<PgliteSupabase['request']>[1]) => { const r = await sb.request(path, init); return { status: r.status, body: await r.json() as { data?: any; error?: string } } } // eslint-disable-line @typescript-eslint/no-explicit-any
const cron = (path: string) => call(`/api/cron/${path}`, { method: 'POST', body: {}, admin: null, headers: { Authorization: `Bearer ${sb.env.CRON_SECRET}` } })

beforeEach(async () => {
  await sb.reset()
  vi.useFakeTimers({ now: EVENING, toFake: ['Date'] })
  const types = ['asset', 'asset', 'asset', 'liability', 'liability', 'equity', 'income', 'income']
  await sb.pg.exec(`
    INSERT INTO gl_entities (id, name, accounting_basis) VALUES ('${E}', 'Evening LLC', 'accrual');
    INSERT INTO gl_accounts (id, entity_id, qb_name, account_type) VALUES ${types.map((t, i) => `('${A(i + 1)}', '${E}', 'Account ${i + 1}', '${t}')`).join(',')};
    INSERT INTO gl_ar_accounts (entity_id, role, account_id, updated_by) VALUES ${[['ar', 2], ['undeposited_funds', 3], ['security_deposit', 4], ['prepaid_rent', 5], ['rent', 7], ['other', 8], ['late_fee', 8], ['cam_true_up', 8]].map(([r, a]) => `('${E}', '${r}', '${A(a as number)}', 't')`).join(',')};
    INSERT INTO properties (id, name, address, city, state, zip, entity_llc, gl_entity_id, cam_denominator_rsf) VALUES ('${P}', 'Evening Park', '1 Sample Way', 'Sampleton', 'OH', '43001', 'Evening LLC', '${E}', 10000);
    INSERT INTO units (id, property_id, suite, sf) VALUES ('${U}', '${P}', '1', 1000);
    INSERT INTO tenants (id, name) VALUES ('${T}', 'Sample Tenant');
    INSERT INTO leases (id, unit_id, tenant_id, status, start_date, end_date, base_rent_monthly) VALUES ('${L}', '${U}', '${T}', 'active', '2025-01-01', '2029-12-31', 1000);
    SELECT gl_post_opening_balance('${E}', '2026-10-01', '[{"account_id":"${A(1)}","debit_cents":1000000},{"account_id":"${A(6)}","credit_cents":1000000}]', 't');
    SELECT gl_confirm_ar_tieout('${E}', 't');
    INSERT INTO charges (lease_id, amount, idempotency_key, charge_date, due_date, period_start, period_end, type, source) VALUES
      ('${L}', 1000, 'oct', '2026-10-01', '2026-10-01', '2026-10-01', '2026-10-31', 'rent', 'manual'), ('${L}', 1000, 'dec', '2026-12-01', '2026-12-01', '2026-12-01', '2026-12-31', 'rent', 'auto');`)
})
afterEach(() => { vi.useRealTimers() })

const post = async (through: string) => {
  const plan = await call(`/api/gl/entities/${E}/ar/run`, { body: { through } })
  if (plan.status !== 200) return plan
  return call(`/api/gl/entities/${E}/ar/run`, { body: { through, apply: true, expected_plan_hash: plan.body.data.plan_hash } })
}

describe('at 7 pm in Chicago', () => {
  it('the ledger is on the Central day, and will not take the UTC one', async () => {
    expect(await rows('SELECT gl_today()::text d, current_date::text u')).toEqual([{ d: TODAY, u: TOMORROW }])
    expect((await call('/api/payments', { body: { lease_id: L, payment_date: TOMORROW, amount: 1000, method: 'check' } })).status).toBe(201)
    expect(await post(TOMORROW)).toMatchObject({ status: 422, body: { error: expect.stringMatching(/today/) } })
    expect((await post(TODAY)).status).toBeLessThan(300)
    expect(await rows(`SELECT 1 FROM gl_ar_postings WHERE kind = 'payment'`)).toEqual([]) // left out of today's run
  })
  it('a tenant’s online payment is dated today', async () => {
    await sb.pg.query(`SELECT reserve_payment_intent('${L}', gen_random_uuid(), 50000, NULL)`)
    expect(await rows('SELECT payment_date::text d FROM payments')).toEqual([{ d: TODAY }])
  })
  it('an autopay debit is dated today', async () => {
    await sb.pg.exec(`UPDATE tenants SET stripe_customer_id = 'cus_sample'; UPDATE leases SET autopay_enabled = TRUE, autopay_payment_method_id = 'pm_sample'; UPDATE charges SET charge_date = '2026-11-01', due_date = '2026-11-01', period_start = '2026-11-01', period_end = '2026-11-30' WHERE idempotency_key = 'dec'`)
    const r = await cron('monthly-billing')
    expect([r.status, r.body]).toEqual([200, expect.objectContaining({ autopayErrors: 0 })])
    expect(await rows('SELECT payment_date::text d FROM payments')).toEqual([{ d: TODAY }])
  })
  it('a late fee is dated today, and the ledger takes it', async () => {
    await sb.pg.exec(`INSERT INTO payments (lease_id, payment_date, amount, method) VALUES ('${L}', '2026-11-20', 1, 'check')`)
    expect((await cron('delinquency-check')).body).toMatchObject({ late_fees_posted: 1 })
    expect(await rows(`SELECT charge_date::text c, due_date::text d FROM charges WHERE type = 'late_fee'`)).toEqual([{ c: TODAY, d: TODAY }])
    await post(TODAY)
    expect(await rows(`SELECT 1 AS n FROM gl_ar_postings p JOIN charges c ON c.id = p.source_id WHERE c.type = 'late_fee'`)).toEqual([{ n: 1 }])
  })
  it('a CAM true-up is dated today', async () => {
    await sb.pg.exec(`INSERT INTO expenses (property_id, expense_date, category, amount, recoverable) VALUES ('${P}', '2025-03-01', 'taxes', 20000, true)`)
    const draft = await call('/api/cam/calculate', { body: { lease_id: L, reconciliation_year: 2025 } })
    expect(draft.status).toBe(200)
    const months = draft.body.data.estimate_months_unbilled
    if (months.length) expect((await call(`/api/cam/${draft.body.data.id}/prior-estimates`, { method: 'PUT', body: { amount: 0, months, billed_in_app: 0, note: 'None' } })).status).toBe(200)
    expect(await call(`/api/cam/${draft.body.data.id}/approve`, { body: {} })).toMatchObject({ status: 200 })
    expect(await rows(`SELECT charge_date::text c, due_date::text d FROM charges WHERE type = 'cam_true_up'`)).toEqual([{ c: TODAY, d: TODAY }])
  })
  it('a lease whose last day is today is not yet a holdover in the CAM pool', async () => {
    const warnings = async () => (await call(`/api/cam/pool?property_id=${P}&year=2026`)).body.data.warnings.filter((w: string) => /^Holdover/.test(w))
    await sb.pg.exec(`UPDATE leases SET end_date = '${TODAY}'`)
    expect(await warnings()).toEqual([])
    vi.setSystemTime(new Date('2026-12-05T06:00:00Z'))
    expect(await warnings()).toHaveLength(1)
  })
  it('a balance is aged, and a promise judged, by today', async () => {
    await sb.pg.exec(`UPDATE charges SET due_date = '2026-12-04' WHERE idempotency_key = 'dec'; DELETE FROM charges WHERE idempotency_key = 'oct'`)
    const aging = await call('/api/reports/ar-aging')
    expect(aging.body.data[0]).toMatchObject({ buckets: { current: 1000 } })
    await call('/api/collections/promises', { body: { lease_id: L, promised_date: TODAY, amount: 100 } })
    expect((await call('/api/collections/promises')).body.data).toEqual([expect.objectContaining({ lapsed: false })])
  })
})
