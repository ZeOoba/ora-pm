// The Cloudflare timer against the real billing route on the real schema.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { run } from '../../workers/billing-timer/index'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'

let sb: PgliteSupabase
beforeAll(async () => { sb = await startPgliteSupabase() }, 120_000)
afterAll(async () => { vi.useRealTimers(); vi.unstubAllGlobals(); await sb.stop() })

it('practice writes nothing; live bills each charge once, however often it runs', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-02-01T13:10:00Z') })
  await sb.reset()
  await sb.pg.exec(`
    WITH p AS (INSERT INTO properties (name, address, city, state) VALUES ('Sample Park', '1 Main St', 'Sampletown', 'OH') RETURNING id),
    t AS (INSERT INTO tenants (name) VALUES ('Acme Sample') RETURNING id),
    u AS (INSERT INTO units (property_id, suite, sf, status) SELECT id, 'A', 1000, 'occupied' FROM p RETURNING id)
    INSERT INTO leases (tenant_id, unit_id, start_date, end_date, base_rent_monthly, cam_estimate_monthly) SELECT t.id, u.id, '2027-01-01', '2029-12-31', 1000, 100 FROM t, u`)
  const charges = async () => (await sb.pg.query<{ period_start: string; amount: string }>('SELECT period_start::text, amount FROM charges ORDER BY amount')).rows.map((c) => [c.period_start, Number(c.amount)])
  const original = globalThis.fetch
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => (String(url).startsWith('https://app.test')
    ? sb.request(String(url).slice('https://app.test'.length), { method: 'POST', body: {}, admin: null, headers: init.headers as Record<string, string> })
    : original(url, init)))
  const env = (BILLING_MODE: string, secret = sb.env.CRON_SECRET as string) => ({ BASE_URL: 'https://app.test', BILLING_MODE, CRON_SECRET: secret })
  const now = new Date()

  await expect(run(env('live', 'wrong'), now)).rejects.toThrow(/401/)
  expect(await run(env('practice'), now)).toMatch(/^practice 2027-2: 1 lease\(s\) would bill, 0 need review/)
  expect(await charges()).toEqual([])
  expect(await run(env('live'), now)).toMatch(/posted=2 skipped=0 .*remaining=0/)
  const billed = [['2027-02-01', 100], ['2027-02-01', 1000]]
  expect(await charges()).toEqual(billed)
  expect(await run(env('live'), now)).toMatch(/posted=0 skipped=2 .*remaining=0/)
  expect(await charges()).toEqual(billed)
})
