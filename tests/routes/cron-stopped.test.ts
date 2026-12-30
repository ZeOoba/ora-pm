// Cloudflare may stop a request part way (error 1102 for CPU time, or a refused outgoing call). Wherever billing with
// autopay or the late-fee check stops, running it again must charge and debit each tenant once, and say what is left.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startPgliteSupabase, type PgliteSupabase } from '../fixtures/pglite-supabase'
import { RECENT_PAYMENT, seedOwner } from '../limits/seed'

vi.mock('../../server/lib/rate-limit', async (original) => ({ ...await original<object>(), checkRateLimit: async () => ({ allowed: true, retryAfterMs: 0 }) }))

let sb: PgliteSupabase
let local: typeof fetch
/** Calls allowed to leave before the request is stopped, and what left. */
let allowed = Infinity
let calls = 0
let debits: string[] = []
let stop = () => {}
const UNFINISHED = `autopay_period IS NOT NULL AND stripe_payment_intent_id IS NULL`

beforeAll(async () => {
  sb = await startPgliteSupabase({ STRIPE_SECRET_KEY: 'sk_test_invented', LATE_FEES_ENABLED: 'true' })
  await seedOwner(sb.pg, { companies: 2, properties: 2, tenants: 8, years: 1 })
  await sb.pg.exec(`UPDATE leases SET autopay_enabled = TRUE, autopay_payment_method_id = 'pm_sample' WHERE id IN (SELECT id FROM leases ORDER BY id LIMIT 3); ${RECENT_PAYMENT}; CREATE TABLE seeded AS SELECT id FROM charges UNION ALL SELECT id FROM payments`)
  local = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (++calls > allowed) { stop(); return new Promise(() => {}) } // the request ends here: nothing after this call runs
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith('https://api.stripe.com/')) return local(input, init)
    const lease = new URLSearchParams(String(init?.body)).get('metadata[lease_id]')!
    debits.push(lease)
    return Response.json({ id: `pi_${lease}`, object: 'payment_intent', status: 'processing' })
  }) as typeof fetch
}, 120_000)
afterAll(async () => { globalThis.fetch = local; await sb.stop() })

type Reply = { posted: number; skipped: number; autopayErrors: number; remaining: number; errorMessages: string[]; late_fees_posted: number; delinquent_count: number }
const send = (path: string) => sb.request(`/api/cron/${path}`, { method: 'POST', body: {}, admin: null, headers: { Authorization: 'Bearer local-cron-secret' } })
async function run(path: string): Promise<{ body: Reply; calls: number }> {
  allowed = Infinity; calls = 0
  const res = await send(path)
  return { body: await res.json() as Reply, calls }
}
async function runStopped(path: string, after: number) {
  allowed = after; calls = 0
  const stopped = new Promise<void>((ok) => { stop = ok })
  await Promise.race([stopped, send(path).then(() => { throw new Error('the request was not stopped') })])
}
async function startOver() {
  debits = []
  await sb.pg.exec(`SET session_replication_role = replica; DELETE FROM charges WHERE id NOT IN (SELECT id FROM seeded); DELETE FROM payments WHERE id NOT IN (SELECT id FROM seeded); SET session_replication_role = DEFAULT`)
}
const count = async (from: string) => (await sb.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${from}`)).rows[0].n
const newCharges = async () => (await sb.pg.query(`SELECT lease_id, type, amount, due_date, idempotency_key FROM charges WHERE id NOT IN (SELECT id FROM seeded) ORDER BY idempotency_key`)).rows

describe('a scheduled request stopped part way, then run again', () => {
  it('monthly billing: the same charges, no second debit, and every debit left unfinished is reported', async () => {
    await startOver()
    const whole = await run('monthly-billing')
    expect([whole.body.remaining, debits.length]).toEqual([0, 3])
    const charges = await newCharges()
    let stuck = 0
    for (let k = 1; k < whole.calls; k++) {
      await startOver()
      await runStopped('monthly-billing', k)
      const again = await run('monthly-billing')
      expect(again.body.remaining, `stopped after ${k} calls`).toBe(0)
      expect(await newCharges(), `stopped after ${k} calls`).toEqual(charges)
      expect(new Set(debits).size, `stopped after ${k} calls`).toBe(debits.length)
      const unfinished = await count(`payments WHERE ${UNFINISHED}`)
      stuck += unfinished
      expect(await count(`payments WHERE autopay_period IS NOT NULL`)).toBe(3)
      expect(again.body.autopayErrors, `stopped after ${k} calls`).toBe(unfinished)
      expect(again.body.errorMessages.filter((m) => /no answer from Stripe was saved/.test(m)), `stopped after ${k} calls`).toHaveLength(unfinished)
    }
    expect(stuck).toBeGreaterThan(3) // before and after Stripe, for each debit
  }, 300_000)

  it('late fees: one each, whatever the first run got to', async () => {
    await startOver()
    const whole = await run('delinquency-check')
    expect(whole.body.late_fees_posted).toBeGreaterThan(1)
    const charges = await newCharges()
    for (let k = 1; k < whole.calls; k++) {
      await startOver()
      await runStopped('delinquency-check', k)
      const again = await run('delinquency-check')
      expect(again.body.delinquent_count).toBe(whole.body.delinquent_count)
      expect(await newCharges(), `stopped after ${k} calls`).toEqual(charges)
    }
    // Two runs at the same time: the second one's insert is refused as a whole, and it tries each fee alone.
    await startOver()
    allowed = Infinity
    const both = await Promise.all([send('delinquency-check'), send('delinquency-check')].map(async (r) => await (await r).json() as Reply))
    expect(both.map((b) => b.late_fees_posted).sort()).toEqual([0, whole.body.late_fees_posted])
    expect(await newCharges()).toEqual(charges)
  }, 120_000)
})
